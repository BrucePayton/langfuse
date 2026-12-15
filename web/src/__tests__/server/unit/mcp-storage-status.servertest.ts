import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStorageStatus } from "@/src/features/mcp/server/storage/status";
import { storageFeature } from "@/src/features/mcp/server/storage";
import { analyzeTraceObservations } from "@/src/features/mcp/server/observations/tools/traceDiagnosisAnalysis";
import { authorizeOpsInspectRequest } from "@/src/features/ops-inspect/server/auth";
import { buildOpsDiagnosis } from "@/src/features/ops-inspect/server/diagnosis";
import {
  deriveBullMqQueueStatus,
  summarizeDelayedJobs,
} from "@/src/features/ops-inspect/server/probes";
import { mockServerContext } from "../mcp-helpers";

vi.hoisted(() => {
  delete process.env.NEXT_PUBLIC_LANGFUSE_CLOUD_REGION;
  process.env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID = "operations-project";
  process.env.LANGFUSE_INSPECT_TOKEN = "secret-inspect-token-12345";
});

const now = Date.parse("2026-12-03T01:00:00Z");

describe("MCP storage status and ops inspect diagnostics", () => {
  let directory: string;
  let path: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "langfuse-storage-"));
    path = join(directory, "status.json");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true });
  });

  async function writeSample(usedBytes: number, projectBytes: number) {
    await writeFile(
      path,
      JSON.stringify({
        sampledAt: new Date(now).toISOString(),
        thresholdPercent: 50,
        filesystems: [
          {
            volumes: ["langfuse_postgres_data"],
            capacityBytes: 1000,
            usedBytes,
            projectBytes,
            mountpoint: "/private/path",
          },
        ],
      }),
    );
  }

  it("alerts only at the exact threshold and returns no host paths", async () => {
    await writeSample(499, 300);
    expect(await readStorageStatus(path, now)).toMatchObject({
      status: "ok",
      severity: "ok",
    });
    await writeSample(500, 300);
    expect(await readStorageStatus(path, now)).toMatchObject({
      status: "alert",
      severity: "warn",
      filesystems: [{ usedPercent: 50, alertReasons: ["filesystem_usage"] }],
    });
    await writeSample(600, 500);
    const status = await readStorageStatus(path, now);
    expect(status).toMatchObject({
      status: "alert",
      severity: "warn",
      filesystems: [
        {
          projectPercent: 50,
          alertReasons: ["filesystem_usage", "project_volume_usage"],
        },
      ],
    });
    expect(JSON.stringify(status)).not.toContain("/private/path");
  });

  it("computes per-volume breakdown, critical severity, and growth ETA from history", async () => {
    const earlier = new Date(now - 3600 * 1000).toISOString();
    await writeFile(
      path,
      JSON.stringify({
        sampledAt: new Date(now).toISOString(),
        thresholdPercent: 60,
        warnPercent: 60,
        criticalPercent: 80,
        filesystems: [
          {
            volumes: ["langfuse_postgres_data", "langfuse_clickhouse_data"],
            volumeBytes: {
              langfuse_postgres_data: 150,
              langfuse_clickhouse_data: 650,
            },
            capacityBytes: 1000,
            usedBytes: 820,
            projectBytes: 800,
          },
        ],
        history: [
          {
            sampledAt: earlier,
            filesystems: [
              {
                volumes: ["langfuse_postgres_data", "langfuse_clickhouse_data"],
                capacityBytes: 1000,
                usedBytes: 760,
                projectBytes: 740,
              },
            ],
          },
        ],
      }),
    );

    const status = await readStorageStatus(path, now);
    expect(status).toMatchObject({
      status: "alert",
      severity: "critical",
      warnPercent: 60,
      criticalPercent: 80,
      filesystems: [
        {
          severity: "critical",
          volumeBreakdown: [
            {
              volume: "langfuse_clickhouse_data",
              bytes: 650,
              percentOfCapacity: 65,
              percentOfProject: 81.25,
            },
            {
              volume: "langfuse_postgres_data",
              bytes: 150,
              percentOfCapacity: 15,
              percentOfProject: 18.75,
            },
          ],
          growth: {
            windowSeconds: 3600,
            usedGrowthBytesPerHour: 60,
            projectGrowthBytesPerHour: 60,
            estimatedDaysToCritical: null,
            estimatedDaysToFull: 0.1,
          },
        },
      ],
    });
  });

  it("distinguishes missing, malformed and stale samples", async () => {
    expect(await readStorageStatus(path, now)).toEqual({
      status: "unavailable",
    });
    await writeFile(path, "invalid-json");
    expect(await readStorageStatus(path, now)).toEqual({
      status: "unavailable",
    });
    await writeSample(600, 500);
    expect(await readStorageStatus(path, now + 31 * 60 * 1000)).toMatchObject({
      status: "stale",
      severity: "stale",
    });
  });

  it("raises critical storage alerts and findings on inode exhaustion when byte usage is low", async () => {
    await writeFile(
      path,
      JSON.stringify({
        sampledAt: new Date(now).toISOString(),
        thresholdPercent: 50,
        warnPercent: 50,
        criticalPercent: 80,
        filesystems: [
          {
            volumes: ["langfuse_minio_data"],
            volumeBytes: { langfuse_minio_data: 40 },
            capacityBytes: 1000,
            usedBytes: 100,
            projectBytes: 40,
            inodesTotal: 10000,
            inodesUsed: 8500,
          },
        ],
      }),
    );

    const status = await readStorageStatus(path, now);
    expect(status).toMatchObject({
      status: "alert",
      severity: "critical",
      filesystems: [
        {
          usedPercent: 10,
          projectPercent: 4,
          inodesTotal: 10000,
          inodesUsed: 8500,
          inodesUsedPercent: 85,
          severity: "critical",
          alertReasons: ["filesystem_inode_usage"],
        },
      ],
    });

    const diagnosis = buildOpsDiagnosis({
      cluster: {
        generatedAt: "2026-12-03T01:00:00Z",
        version: "4.86.0",
        writeMode: "events_only",
        uptimeSeconds: 3600,
        webMemoryRssBytes: 128 * 1024 * 1024,
        postgres: {
          status: "ok",
          latencyMs: 2,
          totalConnections: 5,
          maxConnections: 100,
          connectionPercent: 5,
          activeQueries: 1,
          idleInTransaction: 0,
          longestQuerySeconds: 0,
          processes: [],
        },
        clickhouse: {
          status: "ok",
          latencyMs: 4,
          version: "26.3",
          hasEventsLast3m: true,
          eventsLast1h: 50,
          unfinishedMutations: 0,
          failingMutations: 0,
        },
        redis: {
          status: "ok",
          latencyMs: 1,
          usedMemoryBytes: 16 * 1024 * 1024,
          maxMemoryBytes: 512 * 1024 * 1024,
          memoryPercent: 3.1,
          evictedKeys: 0,
          connectedClients: 4,
        },
        eventPropagation: {
          enabled: true,
          lastRunStartedAt: "2026-12-03T00:59:00Z",
          secondsSinceLastRun: 60,
          lastProcessedPartition: "2026-12-03T00:58:00Z",
          propagationDelaySeconds: 120,
          thresholdSeconds: 900,
          stuck: false,
        },
        backgroundMigrations: { status: "ok", items: [] },
      },
      hostStorage: status,
      databaseStorage: {
        clickhouse: {
          status: "ok",
          disks: [],
          tables: [],
          mutations: {
            unfinishedCount: 0,
            failingCount: 0,
            oldestAgeSeconds: 0,
          },
        },
        postgres: { status: "ok", databaseBytes: 1024, tables: [] },
      },
      queues: {
        generatedAt: "2026-12-03T01:00:00Z",
        status: "ok",
        totals: {
          queuesTotal: 1,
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
      },
    });

    expect(diagnosis.overallStatus).toBe("critical");
    expect(diagnosis.findings[0]).toMatchObject({
      code: "host_storage_critical",
      severity: "critical",
    });
    expect(diagnosis.findings[0]?.title).toContain("Inode 85.0%");
    expect(diagnosis.summaryText).toContain("Inode 85.0%");
  });

  it("restricts all ops tools to external keys for the configured operator project", () => {
    const context = { ...mockServerContext(), projectId: "operations-project" };
    expect(storageFeature.isEnabled(context)).toBe(true);
    expect(storageFeature.tools.map((t) => t.definition.name)).toEqual([
      "inspectDeployment",
      "getStorageStatus",
      "inspectQueues",
    ]);
    expect(
      storageFeature.isEnabled({ ...context, projectId: "another-project" }),
    ).toBe(false);
    expect(
      storageFeature.isEnabled({
        ...context,
        inAppAgent: { permissions: "read" },
      }),
    ).toBe(false);
  });

  it("ranks operational findings by severity across database, redis, pipeline, and queues", () => {
    const diagnosis = buildOpsDiagnosis({
      cluster: {
        generatedAt: "2026-12-03T01:00:00Z",
        version: "4.86.0",
        writeMode: "events_only",
        uptimeSeconds: 3600,
        webMemoryRssBytes: 256 * 1024 * 1024,
        postgres: {
          status: "ok",
          latencyMs: 3,
          totalConnections: 82,
          maxConnections: 100,
          connectionPercent: 82,
          activeQueries: 4,
          idleInTransaction: 0,
          longestQuerySeconds: 2,
          processes: [],
        },
        clickhouse: {
          status: "ok",
          latencyMs: 8,
          version: "26.3",
          hasEventsLast3m: true,
          eventsLast1h: 1200,
          unfinishedMutations: 0,
          failingMutations: 0,
        },
        redis: {
          status: "ok",
          latencyMs: 1,
          usedMemoryBytes: 64 * 1024 * 1024,
          maxMemoryBytes: 512 * 1024 * 1024,
          memoryPercent: 12.5,
          evictedKeys: 3,
          connectedClients: 12,
        },
        eventPropagation: {
          enabled: true,
          lastRunStartedAt: "2026-12-03T00:30:00Z",
          secondsSinceLastRun: 1800,
          lastProcessedPartition: "2026-12-03T00:25:00Z",
          propagationDelaySeconds: 2100,
          thresholdSeconds: 900,
          stuck: true,
        },
        backgroundMigrations: {
          status: "ok",
          items: [],
        },
      },
      hostStorage: { status: "unavailable" },
      databaseStorage: {
        clickhouse: {
          status: "ok",
          disks: [
            {
              name: "default",
              totalBytes: 1000,
              freeBytes: 400,
              usedBytes: 600,
              usedPercent: 60,
            },
          ],
          tables: [],
          mutations: {
            unfinishedCount: 0,
            failingCount: 0,
            oldestAgeSeconds: 0,
          },
        },
        postgres: {
          status: "ok",
          databaseBytes: 1024,
          tables: [],
        },
      },
      queues: {
        generatedAt: "2026-12-03T01:00:00Z",
        status: "ok",
        totals: {
          queuesTotal: 2,
          queuesWithBacklog: 0,
          queuesWithFailures: 1,
          waiting: 0,
          active: 1,
          delayed: 0,
          scheduled: 0,
          retrying: 0,
          failed: 4,
          maxWaitingAgeSeconds: null,
        },
        queues: [
          {
            queueName: "otel-ingestion-queue",
            category: "ingestion",
            shards: 1,
            waiting: 0,
            active: 1,
            delayed: 0,
            scheduled: 0,
            retrying: 0,
            failed: 4,
            oldestWaitingAgeSeconds: null,
            status: "warn",
            recentFailures: [],
          },
        ],
      },
    });

    expect(diagnosis.overallStatus).toBe("critical");
    expect(diagnosis.findings[0]?.severity).toBe("critical");
    const codes = diagnosis.findings.map((f) => f.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "redis_evictions",
        "event_propagation_stuck",
        "postgres_connections_warn",
        "clickhouse_disk_warn",
        "queues_failed_jobs",
      ]),
    );
    expect(diagnosis.summaryText).toContain("CRITICAL");
  });

  it("decomposes trace time table, idle gaps, and repeated sibling errors without raw text", () => {
    const t0 = Date.parse("2026-12-03T01:00:00.000Z");
    const analysis = analyzeTraceObservations([
      {
        id: "root-span",
        startTime: new Date(t0),
        endTime: new Date(t0 + 2000),
        parentObservationId: null,
        type: "SPAN",
        level: "ERROR",
        latency: 2,
        timeToFirstToken: null,
        totalCost: null,
        promptName: null,
        promptVersion: null,
      },
      {
        id: "gen-attempt-1",
        startTime: new Date(t0 + 100),
        endTime: new Date(t0 + 1100),
        parentObservationId: "root-span",
        type: "GENERATION",
        level: "ERROR",
        latency: 1,
        timeToFirstToken: 0.25,
        totalCost: 0.001,
        promptName: "qa",
        promptVersion: 2,
      },
      {
        id: "gen-attempt-2",
        startTime: new Date(t0 + 5000),
        endTime: new Date(t0 + 7000),
        parentObservationId: "root-span",
        type: "GENERATION",
        level: "ERROR",
        latency: 2,
        timeToFirstToken: 0.45,
        totalCost: 0.002,
        promptName: "qa",
        promptVersion: 2,
      },
    ]);

    expect(analysis.leafOrPrimaryErrors.map((e) => e.id)).toEqual([
      "gen-attempt-1",
      "gen-attempt-2",
    ]);
    expect(analysis.activity).toMatchObject({
      traceWallClockMs: 7000,
      activeWallClockMs: 4000,
      idleWallClockMs: 3000,
      totalCost: 0.003,
      idleGaps: [
        {
          durationMs: 3000,
          afterObservationId: "root-span",
          beforeObservationId: "gen-attempt-2",
        },
      ],
    });
    const genRow = analysis.activity.byType.find(
      (r) => r.type === "GENERATION",
    );
    expect(genRow).toMatchObject({
      count: 2,
      errorCount: 2,
      wallClockMs: 3000,
      avgTimeToFirstTokenMs: 350,
    });
    expect(analysis.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining([
        "leaf_errors",
        "repeated_sibling_errors",
        "idle_gaps_detected",
      ]),
    );
  });

  it("enforces X-Inspect-Token constant-time check and rejects invalid tokens", async () => {
    const res = {} as NextApiResponse;
    const denied = await authorizeOpsInspectRequest(
      {
        headers: { "x-inspect-token": "wrong-token" },
      } as unknown as NextApiRequest,
      res,
    );
    expect(denied).toMatchObject({ authorized: false, status: 401 });

    const allowed = await authorizeOpsInspectRequest(
      {
        headers: { "x-inspect-token": "secret-inspect-token-12345" },
      } as unknown as NextApiRequest,
      res,
    );
    expect(allowed).toEqual({
      authorized: true,
      mode: "token",
      operatorProjectId: "operations-project",
    });
  });

  it("distinguishes healthy cron scheduler delayed jobs from backoff retries and initial debounce delays", () => {
    const idleCron = summarizeDelayedJobs({
      delayedTotal: 1,
      repeatSchedulerCount: 1,
      samples: [
        {
          jobId: "repeat:event-propagation-job:1797303600000",
          attemptsMade: null,
          repeatJobKey: "event-propagation-job",
        },
      ],
    });
    expect(idleCron).toEqual({ scheduled: 1, retrying: 0 });
    expect(
      deriveBullMqQueueStatus({
        category: "ingestion",
        waiting: 0,
        active: 0,
        delayed: 1,
        scheduled: idleCron.scheduled,
        retrying: idleCron.retrying,
        failed: 0,
        oldestWaitingAgeSeconds: null,
      }),
    ).toBe("ok");

    const cronWithRetryAndDebounce = summarizeDelayedJobs({
      delayedTotal: 3,
      repeatSchedulerCount: 1,
      samples: [
        {
          jobId: "repeat:blobstorage-integration-job:1797304800000",
          attemptsMade: "0",
          repeatJobKey: "blobstorage-integration-job",
        },
        {
          jobId: "repeat:blobstorage-integration-job:1797303600000",
          attemptsMade: "2",
          repeatJobKey: "blobstorage-integration-job",
        },
        {
          jobId: "debounce-trace-123",
          attemptsMade: null,
          repeatJobKey: null,
        },
      ],
    });
    expect(cronWithRetryAndDebounce).toEqual({ scheduled: 1, retrying: 1 });
    expect(
      deriveBullMqQueueStatus({
        category: "integrations",
        waiting: 0,
        active: 0,
        delayed: 3,
        scheduled: cronWithRetryAndDebounce.scheduled,
        retrying: cronWithRetryAndDebounce.retrying,
        failed: 0,
        oldestWaitingAgeSeconds: null,
      }),
    ).toBe("warn");
    expect(
      deriveBullMqQueueStatus({
        category: "ingestion",
        waiting: 0,
        active: 0,
        delayed: 1,
        scheduled: 0,
        retrying: 0,
        failed: 0,
        oldestWaitingAgeSeconds: null,
      }),
    ).toBe("active");

    const diagnosis = buildOpsDiagnosis({
      cluster: {
        generatedAt: "2026-12-03T01:00:00Z",
        version: "4.86.0",
        writeMode: "events_only",
        uptimeSeconds: 3600,
        webMemoryRssBytes: 128 * 1024 * 1024,
        postgres: {
          status: "ok",
          latencyMs: 2,
          totalConnections: 5,
          maxConnections: 100,
          connectionPercent: 5,
          activeQueries: 1,
          idleInTransaction: 0,
          longestQuerySeconds: 0,
          processes: [],
        },
        clickhouse: {
          status: "ok",
          latencyMs: 4,
          version: "26.3",
          hasEventsLast3m: true,
          eventsLast1h: 50,
          unfinishedMutations: 0,
          failingMutations: 0,
        },
        redis: {
          status: "ok",
          latencyMs: 1,
          usedMemoryBytes: 16 * 1024 * 1024,
          maxMemoryBytes: 512 * 1024 * 1024,
          memoryPercent: 3.1,
          evictedKeys: 0,
          connectedClients: 4,
        },
        eventPropagation: {
          enabled: true,
          lastRunStartedAt: "2026-12-03T00:59:00Z",
          secondsSinceLastRun: 60,
          lastProcessedPartition: "2026-12-03T00:58:00Z",
          propagationDelaySeconds: 120,
          thresholdSeconds: 900,
          stuck: false,
        },
        backgroundMigrations: { status: "ok", items: [] },
      },
      hostStorage: { status: "unavailable" },
      databaseStorage: {
        clickhouse: {
          status: "ok",
          disks: [],
          tables: [],
          mutations: {
            unfinishedCount: 0,
            failingCount: 0,
            oldestAgeSeconds: 0,
          },
        },
        postgres: { status: "ok", databaseBytes: 1024, tables: [] },
      },
      queues: {
        generatedAt: "2026-12-03T01:00:00Z",
        status: "ok",
        totals: {
          queuesTotal: 2,
          queuesWithBacklog: 0,
          queuesWithFailures: 0,
          waiting: 0,
          active: 0,
          delayed: 3,
          scheduled: 2,
          retrying: 1,
          failed: 0,
          maxWaitingAgeSeconds: null,
        },
        queues: [
          {
            queueName: "blobstorage-integration-queue",
            category: "integrations",
            shards: 1,
            waiting: 0,
            active: 0,
            delayed: 2,
            scheduled: 1,
            retrying: 1,
            failed: 0,
            oldestWaitingAgeSeconds: null,
            status: "warn",
            recentFailures: [],
          },
          {
            queueName: "event-propagation-queue",
            category: "ingestion",
            shards: 1,
            waiting: 0,
            active: 0,
            delayed: 1,
            scheduled: 1,
            retrying: 0,
            failed: 0,
            oldestWaitingAgeSeconds: null,
            status: "ok",
            recentFailures: [],
          },
        ],
      },
    });

    expect(diagnosis.overallStatus).toBe("warn");
    expect(diagnosis.findings).toEqual([
      expect.objectContaining({
        code: "queues_retrying_jobs",
        severity: "warn",
        title: expect.stringContaining("blobstorage-integration-queue(1)"),
      }),
      expect.objectContaining({
        code: "host_storage_unavailable",
        severity: "info",
      }),
    ]);
    expect(diagnosis.summaryText).toContain("延迟重试=1, 定时待触发=2");
  });
});
