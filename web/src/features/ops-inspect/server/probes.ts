import { VERSION } from "@/src/constants/VERSION";
import { env } from "@/src/env.mjs";
import { prisma } from "@langfuse/shared/src/db";
import {
  CodeEvalExecutionQueue,
  convertDateToClickhouseDateTime,
  EvalExecutionQueue,
  getQueuePrefix,
  IngestionQueue,
  LLMAsJudgeExecutionQueue,
  OtelIngestionQueue,
  queryClickhouse,
  QueueName,
  redis,
  SecondaryEvalExecutionQueue,
  SecondaryIngestionQueue,
  SecondaryOtelIngestionQueue,
  TopicsTraceQueue,
  TraceUpsertQueue,
} from "@langfuse/shared/src/server";
import type {
  BackgroundMigrationSummaryItem,
  BullMqFailedJobSummary,
  BullMqQueueSummary,
  ClusterHealthSnapshot,
  DatabaseStorageBreakdown,
  PostgresProcessGroup,
  QueuesInspectionSnapshot,
} from "../types";
import { withProbeTimeout } from "./concurrency";

const PROBE_TIMEOUT_MS = 5000;
const INSPECT_CH_SETTINGS = { max_execution_time: 4 } as const;
const EVENT_PROPAGATION_LAST_RUN_KEY =
  "langfuse:event-propagation:last-run-started-at";
const EVENT_PROPAGATION_LAST_PARTITION_KEY =
  "langfuse:event-propagation:last-processed-partition";
const EVENT_PROPAGATION_STUCK_SECONDS = 15 * 60;

function toSafeNumber(value: unknown, fallback = 0): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function truncateText(text: unknown, maxChars: number): string {
  const raw = String(text ?? "").trim();
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}… (${raw.length} chars, pass full=true for full error)`;
}

function formatProbeError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return truncateText(error.message, 240);
  }
  return "Probe failed";
}

export async function probeDatabaseStorage(): Promise<DatabaseStorageBreakdown> {
  const [chResult, pgResult] = await Promise.allSettled([
    withProbeTimeout(
      (async () => {
        const [diskRows, tableRows, mutationRows] = await Promise.all([
          queryClickhouse<{
            name: string;
            free_bytes: string;
            total_bytes: string;
          }>({
            query: `
              SELECT
                name,
                toString(free_space) AS free_bytes,
                toString(total_space) AS total_bytes
              FROM system.disks
              ORDER BY total_space DESC
              LIMIT 10
            `,
            clickhouseSettings: INSPECT_CH_SETTINGS,
          }),
          queryClickhouse<{
            table: string;
            rows: string;
            compressed_bytes: string;
            uncompressed_bytes: string;
            active_parts: string;
          }>({
            query: `
              SELECT
                table,
                toString(sum(rows)) AS rows,
                toString(sum(bytes_on_disk)) AS compressed_bytes,
                toString(sum(data_uncompressed_bytes)) AS uncompressed_bytes,
                toString(count()) AS active_parts
              FROM system.parts
              WHERE active = 1 AND database = currentDatabase()
              GROUP BY table
              ORDER BY sum(bytes_on_disk) DESC
              LIMIT 15
            `,
            clickhouseSettings: INSPECT_CH_SETTINGS,
          }),
          queryClickhouse<{
            unfinished_count: string;
            failing_count: string;
            oldest_age_seconds: number | string;
          }>({
            query: `
              SELECT
                toString(count()) AS unfinished_count,
                toString(countIf(latest_fail_reason != '')) AS failing_count,
                max(if(create_time > toDateTime(0), dateDiff('second', create_time, now()), 0)) AS oldest_age_seconds
              FROM system.mutations
              WHERE is_done = 0 AND database = currentDatabase()
            `,
            clickhouseSettings: INSPECT_CH_SETTINGS,
          }),
        ]);

        const disks = diskRows.map((row) => {
          const totalBytes = Math.max(0, toSafeNumber(row.total_bytes));
          const freeBytes = Math.max(0, toSafeNumber(row.free_bytes));
          const usedBytes = Math.max(0, totalBytes - freeBytes);
          return {
            name: row.name,
            totalBytes,
            freeBytes,
            usedBytes,
            usedPercent:
              totalBytes > 0
                ? Number(((usedBytes / totalBytes) * 100).toFixed(2))
                : 0,
          };
        });

        const tables = tableRows.map((row) => {
          const compressedBytes = Math.max(
            0,
            toSafeNumber(row.compressed_bytes),
          );
          const uncompressedBytes = Math.max(
            0,
            toSafeNumber(row.uncompressed_bytes),
          );
          return {
            table: row.table,
            rows: Math.max(0, toSafeNumber(row.rows)),
            compressedBytes,
            uncompressedBytes,
            compressionRatio:
              compressedBytes > 0 && uncompressedBytes > 0
                ? Number((uncompressedBytes / compressedBytes).toFixed(2))
                : null,
            activeParts: Math.max(0, toSafeNumber(row.active_parts)),
          };
        });

        const mut = mutationRows[0];
        return {
          status: "ok" as const,
          disks,
          tables,
          mutations: {
            unfinishedCount: Math.max(0, toSafeNumber(mut?.unfinished_count)),
            failingCount: Math.max(0, toSafeNumber(mut?.failing_count)),
            oldestAgeSeconds: Math.max(
              0,
              toSafeNumber(mut?.oldest_age_seconds),
            ),
          },
        };
      })(),
      PROBE_TIMEOUT_MS,
      "ClickHouse storage probe",
    ),
    withProbeTimeout(
      (async () => {
        const [dbRows, tableRows] = await Promise.all([
          prisma.$queryRaw<Array<{ db_bytes: string }>>`
            SELECT pg_database_size(current_database())::bigint::text AS db_bytes;
          `,
          prisma.$queryRaw<
            Array<{
              table_name: string;
              estimated_rows: string;
              total_bytes: string;
              table_bytes: string;
              index_bytes: string;
            }>
          >`
            SELECT
              relname AS table_name,
              GREATEST(n_live_tup, 0)::bigint::text AS estimated_rows,
              pg_total_relation_size(relid)::bigint::text AS total_bytes,
              pg_relation_size(relid)::bigint::text AS table_bytes,
              pg_indexes_size(relid)::bigint::text AS index_bytes
            FROM pg_stat_user_tables
            ORDER BY pg_total_relation_size(relid) DESC
            LIMIT 15;
          `,
        ]);

        return {
          status: "ok" as const,
          databaseBytes: Math.max(0, toSafeNumber(dbRows[0]?.db_bytes)),
          tables: tableRows.map((row) => ({
            table: row.table_name,
            estimatedRows: Math.max(0, toSafeNumber(row.estimated_rows)),
            totalBytes: Math.max(0, toSafeNumber(row.total_bytes)),
            tableBytes: Math.max(0, toSafeNumber(row.table_bytes)),
            indexBytes: Math.max(0, toSafeNumber(row.index_bytes)),
          })),
        };
      })(),
      PROBE_TIMEOUT_MS,
      "Postgres storage probe",
    ),
  ]);

  return {
    clickhouse:
      chResult.status === "fulfilled"
        ? chResult.value
        : { status: "error", error: formatProbeError(chResult.reason) },
    postgres:
      pgResult.status === "fulfilled"
        ? pgResult.value
        : { status: "error", error: formatProbeError(pgResult.reason) },
  };
}

function parseRedisInfoSection(info: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of info.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    out[line.slice(0, sep)] = line.slice(sep + 1);
  }
  return out;
}

export async function probeClusterHealth(): Promise<ClusterHealthSnapshot> {
  const now = new Date();
  const nowMs = now.getTime();
  const writeMode = env.LANGFUSE_MIGRATION_V4_WRITE_MODE;

  const [pgResult, chResult, redisResult, propagationResult, migrationsResult] =
    await Promise.allSettled([
      withProbeTimeout(
        (async () => {
          const t0 = Date.now();
          const [summaryRows, processRows] = await Promise.all([
            prisma.$queryRaw<
              Array<{
                max_connections: number;
                total_connections: bigint | number;
                active_queries: bigint | number;
                idle_in_tx: bigint | number;
                longest_query_seconds: number | null;
              }>
            >`
              SELECT
                current_setting('max_connections')::int AS max_connections,
                count(*)::int AS total_connections,
                count(*) FILTER (WHERE state = 'active')::int AS active_queries,
                count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS idle_in_tx,
                COALESCE(
                  ROUND(MAX(EXTRACT(EPOCH FROM (now() - query_start))) FILTER (WHERE state = 'active'))::int,
                  0
                ) AS longest_query_seconds
              FROM pg_stat_activity
              WHERE datname = current_database();
            `,
            prisma.$queryRaw<
              Array<{
                app: string | null;
                client_ip: string | null;
                connections: number;
                active_queries: number;
                idle_in_tx: number;
                started_at: Date | null;
                last_active_at: Date | null;
              }>
            >`
              SELECT
                COALESCE(NULLIF(application_name, ''), '(unnamed)') AS app,
                host(client_addr) AS client_ip,
                count(*)::int AS connections,
                count(*) FILTER (WHERE state = 'active')::int AS active_queries,
                count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS idle_in_tx,
                min(backend_start) AS started_at,
                max(COALESCE(state_change, backend_start)) AS last_active_at
              FROM pg_stat_activity
              WHERE datname = current_database()
              GROUP BY 1, 2
              ORDER BY connections DESC, app ASC
              LIMIT 25;
            `,
          ]);
          const latencyMs = Date.now() - t0;
          const summary = summaryRows[0];
          const maxConnections = Math.max(
            1,
            toSafeNumber(summary?.max_connections, 100),
          );
          const totalConnections = Math.max(
            0,
            toSafeNumber(summary?.total_connections),
          );
          const processes: PostgresProcessGroup[] = processRows.map((row) => ({
            applicationName: row.app ?? "(unnamed)",
            clientAddr: row.client_ip ?? null,
            connections: toSafeNumber(row.connections),
            activeQueries: toSafeNumber(row.active_queries),
            idleInTransaction: toSafeNumber(row.idle_in_tx),
            startedAt: row.started_at ? row.started_at.toISOString() : null,
            lastActiveAt: row.last_active_at
              ? row.last_active_at.toISOString()
              : null,
          }));
          return {
            status: "ok" as const,
            latencyMs,
            totalConnections,
            maxConnections,
            connectionPercent: Number(
              ((totalConnections / maxConnections) * 100).toFixed(1),
            ),
            activeQueries: Math.max(0, toSafeNumber(summary?.active_queries)),
            idleInTransaction: Math.max(0, toSafeNumber(summary?.idle_in_tx)),
            longestQuerySeconds: Math.max(
              0,
              toSafeNumber(summary?.longest_query_seconds),
            ),
            processes,
          };
        })(),
        PROBE_TIMEOUT_MS,
        "Postgres health probe",
      ),
      withProbeTimeout(
        (async () => {
          const t0 = Date.now();
          const clickhouseNow = convertDateToClickhouseDateTime(now);
          const freshnessQuery =
            writeMode === "events_only"
              ? queryClickhouse<{ has_3m: number; count_1h: string }>({
                  query: `
                    SELECT
                      countIf(start_time >= {now: DateTime64(3)} - INTERVAL 3 MINUTE) > 0 ? 1 : 0 AS has_3m,
                      toString(count()) AS count_1h
                    FROM events_core
                    WHERE start_time >= {now: DateTime64(3)} - INTERVAL 1 HOUR
                      AND start_time <= {now: DateTime64(3)}
                  `,
                  params: { now: clickhouseNow },
                  clickhouseSettings: INSPECT_CH_SETTINGS,
                })
              : queryClickhouse<{ has_3m: number; count_1h: string }>({
                  query: `
                    SELECT
                      countIf(start_time >= {now: DateTime64(3)} - INTERVAL 3 MINUTE) > 0 ? 1 : 0 AS has_3m,
                      toString(count()) AS count_1h
                    FROM observations
                    WHERE start_time >= {now: DateTime64(3)} - INTERVAL 1 HOUR
                      AND start_time <= {now: DateTime64(3)}
                  `,
                  params: { now: clickhouseNow },
                  clickhouseSettings: INSPECT_CH_SETTINGS,
                });

          const [versionRows, freshnessRows, mutationRows] = await Promise.all([
            queryClickhouse<{ version: string }>({
              query: "SELECT version() AS version",
              clickhouseSettings: INSPECT_CH_SETTINGS,
            }),
            freshnessQuery,
            queryClickhouse<{ unfinished: string; failing: string }>({
              query: `
                SELECT
                  toString(count()) AS unfinished,
                  toString(countIf(latest_fail_reason != '')) AS failing
                FROM system.mutations
                WHERE is_done = 0 AND database = currentDatabase()
              `,
              clickhouseSettings: INSPECT_CH_SETTINGS,
            }),
          ]);

          return {
            status: "ok" as const,
            latencyMs: Date.now() - t0,
            version: versionRows[0]?.version ?? "unknown",
            hasEventsLast3m: Number(freshnessRows[0]?.has_3m ?? 0) > 0,
            eventsLast1h: Math.max(0, toSafeNumber(freshnessRows[0]?.count_1h)),
            unfinishedMutations: Math.max(
              0,
              toSafeNumber(mutationRows[0]?.unfinished),
            ),
            failingMutations: Math.max(
              0,
              toSafeNumber(mutationRows[0]?.failing),
            ),
          };
        })(),
        PROBE_TIMEOUT_MS,
        "ClickHouse health probe",
      ),
      withProbeTimeout(
        (async () => {
          if (!redis) {
            return { status: "unavailable" as const };
          }
          const t0 = Date.now();
          await redis.ping();
          const latencyMs = Date.now() - t0;
          const infoRaw = await redis.info();
          const parsed = parseRedisInfoSection(infoRaw);
          const usedMemoryBytes = Math.max(0, toSafeNumber(parsed.used_memory));
          const rawMax = toSafeNumber(parsed.maxmemory);
          const maxMemoryBytes = rawMax > 0 ? rawMax : null;
          return {
            status: "ok" as const,
            latencyMs,
            usedMemoryBytes,
            maxMemoryBytes,
            memoryPercent:
              maxMemoryBytes !== null
                ? Number(((usedMemoryBytes / maxMemoryBytes) * 100).toFixed(1))
                : null,
            evictedKeys: Math.max(0, toSafeNumber(parsed.evicted_keys)),
            connectedClients: Math.max(
              0,
              toSafeNumber(parsed.connected_clients),
            ),
          };
        })(),
        PROBE_TIMEOUT_MS,
        "Redis health probe",
      ),
      withProbeTimeout(
        (async () => {
          const enabled = writeMode !== "legacy";
          if (!redis || !enabled) {
            return {
              enabled,
              lastRunStartedAt: null,
              secondsSinceLastRun: null,
              lastProcessedPartition: null,
              propagationDelaySeconds: null,
              thresholdSeconds: EVENT_PROPAGATION_STUCK_SECONDS,
              stuck: false,
            };
          }
          const [lastRunRaw, lastPartition] = await Promise.all([
            redis.get(EVENT_PROPAGATION_LAST_RUN_KEY),
            redis.get(EVENT_PROPAGATION_LAST_PARTITION_KEY),
          ]);
          const lastRunMs =
            lastRunRaw !== null && Number.isFinite(Number(lastRunRaw))
              ? Number(lastRunRaw)
              : null;
          const secondsSinceLastRun =
            lastRunMs !== null
              ? Math.max(0, Math.round((nowMs - lastRunMs) / 1000))
              : null;
          const partitionMs = lastPartition ? Date.parse(lastPartition) : NaN;
          const propagationDelaySeconds = !Number.isNaN(partitionMs)
            ? Math.max(0, Math.round((nowMs - partitionMs) / 1000))
            : null;
          return {
            enabled,
            lastRunStartedAt:
              lastRunMs !== null ? new Date(lastRunMs).toISOString() : null,
            secondsSinceLastRun,
            lastProcessedPartition: lastPartition ?? null,
            propagationDelaySeconds,
            thresholdSeconds: EVENT_PROPAGATION_STUCK_SECONDS,
            stuck:
              secondsSinceLastRun !== null &&
              secondsSinceLastRun > EVENT_PROPAGATION_STUCK_SECONDS,
          };
        })(),
        PROBE_TIMEOUT_MS,
        "Event propagation probe",
      ),
      withProbeTimeout(
        (async () => {
          const rows = await prisma.backgroundMigration.findMany({
            orderBy: { name: "asc" },
          });
          const items: BackgroundMigrationSummaryItem[] = rows.map((row) => {
            let status: BackgroundMigrationSummaryItem["status"] = "queued";
            if (row.failedAt) status = "failed";
            else if (row.finishedAt) status = "finished";
            else if (row.workerId) status = "active";
            return {
              name: row.name,
              script: row.script,
              status,
              workerId: row.workerId ?? null,
              failedAt: row.failedAt ? row.failedAt.toISOString() : null,
              failedReason: row.failedReason
                ? truncateText(row.failedReason, 300)
                : null,
              finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
            };
          });
          const hasFailed = items.some((i) => i.status === "failed");
          const hasActive = items.some((i) => i.status === "active");
          let migrationStatus: "failed" | "active" | "ok" = "ok";
          if (hasFailed) {
            migrationStatus = "failed";
          } else if (hasActive) {
            migrationStatus = "active";
          }
          return {
            status: migrationStatus,
            items,
          };
        })(),
        PROBE_TIMEOUT_MS,
        "Background migrations probe",
      ),
    ]);

  return {
    generatedAt: now.toISOString(),
    version: VERSION.replace(/^v/, ""),
    writeMode,
    uptimeSeconds: Math.round(process.uptime()),
    webMemoryRssBytes: process.memoryUsage().rss,
    postgres:
      pgResult.status === "fulfilled"
        ? pgResult.value
        : { status: "error", error: formatProbeError(pgResult.reason) },
    clickhouse:
      chResult.status === "fulfilled"
        ? chResult.value
        : { status: "error", error: formatProbeError(chResult.reason) },
    redis:
      redisResult.status === "fulfilled"
        ? redisResult.value
        : { status: "error", error: formatProbeError(redisResult.reason) },
    eventPropagation:
      propagationResult.status === "fulfilled"
        ? propagationResult.value
        : {
            enabled: writeMode !== "legacy",
            lastRunStartedAt: null,
            secondsSinceLastRun: null,
            lastProcessedPartition: null,
            propagationDelaySeconds: null,
            thresholdSeconds: EVENT_PROPAGATION_STUCK_SECONDS,
            stuck: false,
          },
    backgroundMigrations:
      migrationsResult.status === "fulfilled"
        ? migrationsResult.value
        : {
            status: "error",
            items: [],
            error: formatProbeError(migrationsResult.reason),
          },
  };
}

type LogicalQueueSpec = {
  queueName: string;
  category: BullMqQueueSummary["category"];
  shardNames: string[];
};

const SHARDED_QUEUE_BUILDERS: ReadonlyArray<{
  baseName: QueueName;
  getShardNames: () => string[];
}> = [
  {
    baseName: QueueName.IngestionQueue,
    getShardNames: () => IngestionQueue.getShardNames(),
  },
  {
    baseName: QueueName.IngestionSecondaryQueue,
    getShardNames: () => SecondaryIngestionQueue.getShardNames(),
  },
  {
    baseName: QueueName.OtelIngestionQueue,
    getShardNames: () => OtelIngestionQueue.getShardNames(),
  },
  {
    baseName: QueueName.OtelIngestionSecondaryQueue,
    getShardNames: () => SecondaryOtelIngestionQueue.getShardNames(),
  },
  {
    baseName: QueueName.TraceUpsert,
    getShardNames: () => TraceUpsertQueue.getShardNames(),
  },
  {
    baseName: QueueName.EvaluationExecution,
    getShardNames: () => EvalExecutionQueue.getShardNames(),
  },
  {
    baseName: QueueName.EvaluationExecutionSecondaryQueue,
    getShardNames: () => SecondaryEvalExecutionQueue.getShardNames(),
  },
  {
    baseName: QueueName.LLMAsJudgeExecution,
    getShardNames: () => LLMAsJudgeExecutionQueue.getShardNames(),
  },
  {
    baseName: QueueName.CodeEvalExecution,
    getShardNames: () => CodeEvalExecutionQueue.getShardNames(),
  },
  {
    baseName: QueueName.TopicsTrace,
    getShardNames: () => TopicsTraceQueue.getShardNames(),
  },
];

function classifyQueueCategory(
  queueName: string,
): BullMqQueueSummary["category"] {
  if (
    queueName.includes("ingestion") ||
    queueName.includes("upsert") ||
    queueName.includes("event-propagation")
  ) {
    return "ingestion";
  }
  if (
    queueName.includes("eval") ||
    queueName.includes("judge") ||
    queueName.includes("experiment") ||
    queueName.includes("monitor") ||
    queueName.includes("topic") ||
    queueName.includes("in-app-agent")
  ) {
    return "evaluation";
  }
  if (
    queueName.includes("webhook") ||
    queueName.includes("posthog") ||
    queueName.includes("mixpanel") ||
    queueName.includes("blob") ||
    queueName.includes("notification") ||
    queueName.includes("export")
  ) {
    return "integrations";
  }
  return "maintenance";
}

function buildLogicalQueueSpecs(): LogicalQueueSpec[] {
  const shardedMap = new Map<string, string[]>(
    SHARDED_QUEUE_BUILDERS.map((entry) => [
      entry.baseName,
      entry.getShardNames(),
    ]),
  );

  return Object.values(QueueName).map((queueName) => ({
    queueName,
    category: classifyQueueCategory(queueName),
    shardNames: shardedMap.get(queueName) ?? [queueName],
  }));
}

function bullKey(shardName: string, suffix: string): string {
  const prefix = getQueuePrefix(shardName) ?? "bull";
  return `${prefix}:${shardName}:${suffix}`;
}

const MAX_DELAYED_INSPECT_SAMPLE = 64;

export type DelayedJobMetaSample = {
  jobId: string;
  attemptsMade: string | number | null | undefined;
  repeatJobKey: string | null | undefined;
};

export function summarizeDelayedJobs(params: {
  delayedTotal: number;
  repeatSchedulerCount: number;
  samples: DelayedJobMetaSample[];
}): {
  scheduled: number;
  retrying: number;
} {
  const delayedTotal = Math.max(0, Math.trunc(params.delayedTotal));
  if (delayedTotal === 0) {
    return { scheduled: 0, retrying: 0 };
  }

  let sampledScheduled = 0;
  let sampledRetrying = 0;
  for (const sample of params.samples) {
    const attempts = toSafeNumber(sample.attemptsMade, 0);
    if (attempts > 0) {
      sampledRetrying += 1;
    } else if (
      (typeof sample.repeatJobKey === "string" &&
        sample.repeatJobKey.length > 0) ||
      sample.jobId.startsWith("repeat:")
    ) {
      sampledScheduled += 1;
    }
  }

  if (delayedTotal <= params.samples.length) {
    return {
      scheduled: Math.min(delayedTotal, sampledScheduled),
      retrying: Math.min(
        Math.max(0, delayedTotal - sampledScheduled),
        sampledRetrying,
      ),
    };
  }

  const repeatCap = Math.max(0, Math.trunc(params.repeatSchedulerCount));
  const scheduled =
    repeatCap > 0
      ? Math.min(
          Math.max(0, delayedTotal - sampledRetrying),
          Math.max(sampledScheduled, Math.min(repeatCap, delayedTotal)),
        )
      : Math.min(delayedTotal, sampledScheduled);
  const remainingNonScheduled = Math.max(0, delayedTotal - scheduled);
  const sampledNonScheduled = Math.max(
    0,
    params.samples.length - sampledScheduled,
  );
  const retryRatio =
    sampledNonScheduled > 0 ? sampledRetrying / sampledNonScheduled : 0;
  const retrying = Math.min(
    remainingNonScheduled,
    Math.max(sampledRetrying, Math.round(retryRatio * remainingNonScheduled)),
  );

  return { scheduled, retrying };
}

export function deriveBullMqQueueStatus(params: {
  category: BullMqQueueSummary["category"];
  waiting: number;
  active: number;
  delayed: number;
  scheduled: number;
  retrying: number;
  failed: number;
  oldestWaitingAgeSeconds: number | null;
}): BullMqQueueSummary["status"] {
  const nonScheduledDelayed = Math.max(
    0,
    params.delayed - params.scheduled - params.retrying,
  );
  if (
    (params.category === "ingestion" &&
      params.oldestWaitingAgeSeconds !== null &&
      params.oldestWaitingAgeSeconds >= 600) ||
    params.failed >= 50
  ) {
    return "critical";
  }
  if (
    params.failed > 0 ||
    params.retrying > 0 ||
    (params.oldestWaitingAgeSeconds !== null &&
      params.oldestWaitingAgeSeconds >= 120) ||
    params.waiting >= 1000
  ) {
    return "warn";
  }
  if (params.active > 0 || params.waiting > 0 || nonScheduledDelayed > 0) {
    return "active";
  }
  return "ok";
}

export async function probeBullMqQueues(options?: {
  includeFailures?: boolean;
  maxErrorChars?: number;
}): Promise<QueuesInspectionSnapshot> {
  const now = new Date();
  const nowMs = now.getTime();
  const includeFailures = options?.includeFailures ?? true;
  const maxErrorChars = options?.maxErrorChars ?? 400;

  if (!redis) {
    return {
      generatedAt: now.toISOString(),
      status: "unavailable",
      totals: {
        queuesTotal: 0,
        queuesWithBacklog: 0,
        queuesWithFailures: 0,
        waiting: 0,
        active: 0,
        delayed: 0,
        scheduled: 0,
        retrying: 0,
        failed: 0,
        maxWaitingAgeSeconds: null,
      },
      queues: [],
    };
  }

  try {
    const client = redis;
    const specs = buildLogicalQueueSpecs();

    const queues = await withProbeTimeout(
      Promise.all(
        specs.map(async (spec): Promise<BullMqQueueSummary> => {
          const shardStats = await Promise.all(
            spec.shardNames.map(async (shardName) => {
              const [wait, paused, prioritized, active, delayed, failed] =
                await Promise.all([
                  client.llen(bullKey(shardName, "wait")),
                  client.llen(bullKey(shardName, "paused")),
                  client.zcard(bullKey(shardName, "prioritized")),
                  client.llen(bullKey(shardName, "active")),
                  client.zcard(bullKey(shardName, "delayed")),
                  client.zcard(bullKey(shardName, "failed")),
                ]);

              let scheduled = 0;
              let retrying = 0;
              if (delayed > 0) {
                const [delayedIds, repeatSchedulerCount] = await Promise.all([
                  client.zrange(
                    bullKey(shardName, "delayed"),
                    0,
                    MAX_DELAYED_INSPECT_SAMPLE - 1,
                  ),
                  delayed > MAX_DELAYED_INSPECT_SAMPLE
                    ? client.zcard(bullKey(shardName, "repeat"))
                    : Promise.resolve(0),
                ]);

                // Read ONLY `attemptsMade` and `rjk` metadata fields; NEVER read `data`
                // or `returnvalue` so customer payloads stay untouched.
                let samples: DelayedJobMetaSample[] = [];
                if (delayedIds.length > 0) {
                  if (typeof client.pipeline === "function") {
                    const pipeline = client.pipeline();
                    for (const jobId of delayedIds) {
                      pipeline.hmget(
                        bullKey(shardName, jobId),
                        "attemptsMade",
                        "rjk",
                      );
                    }
                    const pipelineResults = await pipeline.exec();
                    samples = delayedIds.map((jobId, idx) => {
                      const tuple = pipelineResults?.[idx];
                      const values = Array.isArray(tuple?.[1])
                        ? (tuple[1] as Array<string | null>)
                        : [];
                      return {
                        jobId,
                        attemptsMade: values[0] ?? null,
                        repeatJobKey: values[1] ?? null,
                      };
                    });
                  } else {
                    samples = await Promise.all(
                      delayedIds.map(async (jobId) => {
                        const [attemptsMade, repeatJobKey] = await client.hmget(
                          bullKey(shardName, jobId),
                          "attemptsMade",
                          "rjk",
                        );
                        return { jobId, attemptsMade, repeatJobKey };
                      }),
                    );
                  }
                }

                const breakdown = summarizeDelayedJobs({
                  delayedTotal: delayed,
                  repeatSchedulerCount,
                  samples,
                });
                scheduled = breakdown.scheduled;
                retrying = breakdown.retrying;
              }

              return {
                shardName,
                wait,
                paused,
                prioritized,
                waiting: wait + paused + prioritized,
                active,
                delayed,
                scheduled,
                retrying,
                failed,
              };
            }),
          );

          const waiting = shardStats.reduce((sum, s) => sum + s.waiting, 0);
          const active = shardStats.reduce((sum, s) => sum + s.active, 0);
          const delayed = shardStats.reduce((sum, s) => sum + s.delayed, 0);
          const scheduled = shardStats.reduce((sum, s) => sum + s.scheduled, 0);
          const retrying = shardStats.reduce((sum, s) => sum + s.retrying, 0);
          const failed = shardStats.reduce((sum, s) => sum + s.failed, 0);

          let oldestWaitingAgeSeconds: number | null = null;
          if (waiting > 0) {
            const nonEmptyWaitShards = shardStats.filter((s) => s.waiting > 0);
            const headTimestamps = await Promise.all(
              nonEmptyWaitShards.slice(0, 8).map(async (s) => {
                let jobId: string | null = null;
                if (s.wait > 0) {
                  jobId = await client.lindex(bullKey(s.shardName, "wait"), -1);
                } else if (s.prioritized > 0) {
                  const ids = await client.zrange(
                    bullKey(s.shardName, "prioritized"),
                    0,
                    0,
                  );
                  jobId = ids[0] ?? null;
                } else if (s.paused > 0) {
                  jobId = await client.lindex(
                    bullKey(s.shardName, "paused"),
                    -1,
                  );
                }
                if (!jobId) return null;
                const tsRaw = await client.hget(
                  bullKey(s.shardName, jobId),
                  "timestamp",
                );
                const ts = tsRaw !== null ? Number(tsRaw) : NaN;
                return Number.isFinite(ts) && ts > 0 ? ts : null;
              }),
            );
            const validTs = headTimestamps.filter(
              (ts): ts is number => ts !== null,
            );
            if (validTs.length > 0) {
              oldestWaitingAgeSeconds = Math.max(
                0,
                Math.round((nowMs - Math.min(...validTs)) / 1000),
              );
            }
          }

          const recentFailures: BullMqFailedJobSummary[] = [];
          if (includeFailures && failed > 0) {
            const failingShards = shardStats
              .filter((s) => s.failed > 0)
              .slice(0, 3);
            for (const shard of failingShards) {
              const failedIds = await client.zrevrange(
                bullKey(shard.shardName, "failed"),
                0,
                2,
              );
              for (const jobId of failedIds) {
                if (recentFailures.length >= 5) break;
                // Read ONLY job metadata fields; NEVER read `data` or `returnvalue`
                // so customer payloads and integration credentials stay untouched.
                const [name, failedReason, finishedOn, attemptsMade] =
                  await client.hmget(
                    bullKey(shard.shardName, jobId),
                    "name",
                    "failedReason",
                    "finishedOn",
                    "attemptsMade",
                  );
                const finishedMs = finishedOn ? Number(finishedOn) : NaN;
                recentFailures.push({
                  shardName: shard.shardName,
                  jobId,
                  jobName: name || spec.queueName,
                  attemptsMade: Math.max(0, toSafeNumber(attemptsMade)),
                  finishedAt:
                    Number.isFinite(finishedMs) && finishedMs > 0
                      ? new Date(finishedMs).toISOString()
                      : null,
                  failedReason: truncateText(
                    failedReason || "Unknown failure",
                    maxErrorChars,
                  ),
                });
              }
            }
          }

          const status = deriveBullMqQueueStatus({
            category: spec.category,
            waiting,
            active,
            delayed,
            scheduled,
            retrying,
            failed,
            oldestWaitingAgeSeconds,
          });

          return {
            queueName: spec.queueName,
            category: spec.category,
            shards: spec.shardNames.length,
            waiting,
            active,
            delayed,
            scheduled,
            retrying,
            failed,
            oldestWaitingAgeSeconds,
            status,
            recentFailures,
          };
        }),
      ),
      PROBE_TIMEOUT_MS,
      "BullMQ Redis queue probe",
    );

    const statusWeight: Record<BullMqQueueSummary["status"], number> = {
      critical: 3,
      warn: 2,
      active: 1,
      ok: 0,
    };
    queues.sort(
      (a, b) =>
        statusWeight[b.status] - statusWeight[a.status] ||
        b.failed - a.failed ||
        b.retrying - a.retrying ||
        b.waiting - a.waiting ||
        a.queueName.localeCompare(b.queueName),
    );

    const ages = queues
      .map((q) => q.oldestWaitingAgeSeconds)
      .filter((age): age is number => age !== null);

    return {
      generatedAt: now.toISOString(),
      status: "ok",
      totals: {
        queuesTotal: queues.length,
        queuesWithBacklog: queues.filter((q) => q.waiting > 0).length,
        queuesWithFailures: queues.filter((q) => q.failed > 0).length,
        waiting: queues.reduce((sum, q) => sum + q.waiting, 0),
        active: queues.reduce((sum, q) => sum + q.active, 0),
        delayed: queues.reduce((sum, q) => sum + q.delayed, 0),
        scheduled: queues.reduce((sum, q) => sum + q.scheduled, 0),
        retrying: queues.reduce((sum, q) => sum + q.retrying, 0),
        failed: queues.reduce((sum, q) => sum + q.failed, 0),
        maxWaitingAgeSeconds: ages.length > 0 ? Math.max(...ages) : null,
      },
      queues,
    };
  } catch (error) {
    return {
      generatedAt: now.toISOString(),
      status: "error",
      error: formatProbeError(error),
      totals: {
        queuesTotal: 0,
        queuesWithBacklog: 0,
        queuesWithFailures: 0,
        waiting: 0,
        active: 0,
        delayed: 0,
        scheduled: 0,
        retrying: 0,
        failed: 0,
        maxWaitingAgeSeconds: null,
      },
      queues: [],
    };
  }
}
