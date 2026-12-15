import { env } from "@/src/env.mjs";
import { readStorageStatus } from "@/src/features/mcp/server/storage/status";
import { MonitorService } from "@langfuse/shared/monitors/server";
import { buildMonitorUrl } from "@langfuse/shared/src/server";
import type {
  OpsAlertsResponse,
  OpsOverviewResponse,
  OpsStorageResponse,
  QueuesInspectionSnapshot,
} from "../types";
import { withOpsInspectConcurrency } from "./concurrency";
import { buildOpsDiagnosis, buildStorageFindings } from "./diagnosis";
import {
  probeBullMqQueues,
  probeClusterHealth,
  probeDatabaseStorage,
} from "./probes";

export async function getOpsOverview(options?: {
  full?: boolean;
}): Promise<OpsOverviewResponse> {
  const full = options?.full ?? false;
  return await withOpsInspectConcurrency(async () => {
    const [cluster, hostStorage, databaseStorage, queues] = await Promise.all([
      probeClusterHealth(),
      readStorageStatus(),
      probeDatabaseStorage(),
      probeBullMqQueues({
        includeFailures: true,
        maxErrorChars: full ? 2000 : 400,
      }),
    ]);

    const diagnosis = buildOpsDiagnosis({
      cluster,
      hostStorage,
      databaseStorage,
      queues,
    });

    const compactHostStorage =
      !full && hostStorage.status !== "unavailable"
        ? { ...hostStorage, history: hostStorage.history.slice(-16) }
        : hostStorage;

    const topProblemQueues = queues.queues
      .filter((q) => q.status === "critical" || q.status === "warn")
      .slice(0, full ? 50 : 10);

    return {
      generatedAt: cluster.generatedAt,
      overallStatus: diagnosis.overallStatus,
      summaryText: diagnosis.summaryText,
      findings: diagnosis.findings,
      cluster,
      hostStorage: compactHostStorage,
      databaseStorage,
      queuesSummary: {
        status: queues.status,
        ...queues.totals,
        topProblemQueues,
      },
    };
  });
}

export async function getOpsStorageStatus(options?: {
  includeDatabaseBreakdown?: boolean;
  includeHistory?: boolean;
}): Promise<OpsStorageResponse> {
  const includeDb = options?.includeDatabaseBreakdown ?? true;
  const includeHistory = options?.includeHistory ?? true;

  return await withOpsInspectConcurrency(async () => {
    const [rawHostStorage, databaseStorage] = await Promise.all([
      readStorageStatus(),
      includeDb
        ? probeDatabaseStorage()
        : Promise.resolve({
            clickhouse: {
              status: "ok" as const,
              disks: [],
              tables: [],
              mutations: {
                unfinishedCount: 0,
                failingCount: 0,
                oldestAgeSeconds: 0,
              },
            },
            postgres: { status: "ok" as const, databaseBytes: 0, tables: [] },
          }),
    ]);

    const findings = buildStorageFindings({
      hostStorage: rawHostStorage,
      databaseStorage,
    });

    let overallStatus: "ok" | "warn" | "critical" = "ok";
    if (findings.some((f) => f.severity === "critical")) {
      overallStatus = "critical";
    } else if (findings.some((f) => f.severity === "warn")) {
      overallStatus = "warn";
    }

    const hostStorage =
      !includeHistory && rawHostStorage.status !== "unavailable"
        ? { ...rawHostStorage, history: [] }
        : rawHostStorage;

    return {
      generatedAt: new Date().toISOString(),
      overallStatus,
      findings,
      hostStorage,
      databaseStorage,
    };
  });
}

export async function getOpsQueues(options?: {
  state?: "all" | "active" | "problem";
  search?: string;
  full?: boolean;
  limit?: number;
}): Promise<QueuesInspectionSnapshot> {
  const state = options?.state ?? "all";
  const search = (options?.search ?? "").trim().toLowerCase();
  const full = options?.full ?? false;
  const limit = Math.max(1, Math.min(options?.limit ?? 100, 200));

  return await withOpsInspectConcurrency(async () => {
    const snapshot = await probeBullMqQueues({
      includeFailures: true,
      maxErrorChars: full ? 2000 : 400,
    });

    const filtered = snapshot.queues
      .filter((queue) => {
        if (state === "problem") {
          return queue.status === "critical" || queue.status === "warn";
        }
        if (state === "active") {
          const nonScheduledDelayed = Math.max(
            0,
            queue.delayed - queue.scheduled,
          );
          return (
            queue.active > 0 ||
            queue.waiting > 0 ||
            nonScheduledDelayed > 0 ||
            queue.failed > 0
          );
        }
        return true;
      })
      .filter((queue) =>
        search
          ? queue.queueName.toLowerCase().includes(search) ||
            queue.category.toLowerCase().includes(search)
          : true,
      )
      .slice(0, limit);

    return {
      ...snapshot,
      queues: filtered,
    };
  });
}

export async function getOpsProjectAlerts(options?: {
  projectId?: string;
}): Promise<OpsAlertsResponse> {
  const projectId =
    options?.projectId ?? env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID ?? null;
  if (!projectId || env.LANGFUSE_MIGRATION_V4_WRITE_MODE === "legacy") {
    return {
      generatedAt: new Date().toISOString(),
      projectId,
      alerts: [],
    };
  }

  return await withOpsInspectConcurrency(async () => {
    const result = await MonitorService.list(
      { userId: "ops-inspect" },
      {
        projectId,
        page: 1,
        limit: 50,
        orderBy: null,
      },
    );

    return {
      generatedAt: new Date().toISOString(),
      projectId,
      alerts: result.monitors.map((monitor) => ({
        id: monitor.id,
        name: monitor.name,
        status: monitor.status,
        severity: monitor.severity,
        view: monitor.view,
        metric: `${monitor.metric.aggregation}(${monitor.metric.measure})`,
        thresholdOperator: monitor.thresholdOperator,
        alertThreshold: String(monitor.alertThreshold),
        warningThreshold:
          monitor.warningThreshold !== null &&
          monitor.warningThreshold !== undefined
            ? String(monitor.warningThreshold)
            : null,
        tags: monitor.tags,
        updatedAt: monitor.updatedAt.toISOString(),
        url: buildMonitorUrl({ projectId, monitorId: monitor.id }),
      })),
    };
  });
}
