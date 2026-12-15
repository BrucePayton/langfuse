import type { StorageStatusResult } from "@/src/features/mcp/server/storage/status";

type OpsSeverity = "ok" | "info" | "warn" | "critical";

export type OpsFinding = {
  code: string;
  severity: Exclude<OpsSeverity, "ok">;
  category: "storage" | "database" | "redis" | "queues" | "pipeline";
  title: string;
  detail: string;
  nextStep: string;
};

type ClickHouseDiskSummary = {
  name: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
};

type ClickHouseTableStorage = {
  table: string;
  rows: number;
  compressedBytes: number;
  uncompressedBytes: number;
  compressionRatio: number | null;
  activeParts: number;
};

type PostgresTableStorage = {
  table: string;
  estimatedRows: number;
  totalBytes: number;
  tableBytes: number;
  indexBytes: number;
};

export type DatabaseStorageBreakdown = {
  clickhouse:
    | {
        status: "ok";
        disks: ClickHouseDiskSummary[];
        tables: ClickHouseTableStorage[];
        mutations: {
          unfinishedCount: number;
          failingCount: number;
          oldestAgeSeconds: number;
        };
      }
    | {
        status: "error";
        error: string;
      };
  postgres:
    | {
        status: "ok";
        databaseBytes: number;
        tables: PostgresTableStorage[];
      }
    | {
        status: "error";
        error: string;
      };
};

export type PostgresProcessGroup = {
  applicationName: string;
  clientAddr: string | null;
  connections: number;
  activeQueries: number;
  idleInTransaction: number;
  startedAt: string | null;
  lastActiveAt: string | null;
};

export type BackgroundMigrationSummaryItem = {
  name: string;
  script: string;
  status: "active" | "queued" | "finished" | "failed";
  workerId: string | null;
  failedAt: string | null;
  failedReason: string | null;
  finishedAt: string | null;
};

export type ClusterHealthSnapshot = {
  generatedAt: string;
  version: string;
  writeMode: string;
  uptimeSeconds: number;
  webMemoryRssBytes: number;
  postgres:
    | {
        status: "ok";
        latencyMs: number;
        totalConnections: number;
        maxConnections: number;
        connectionPercent: number;
        activeQueries: number;
        idleInTransaction: number;
        longestQuerySeconds: number;
        processes: PostgresProcessGroup[];
      }
    | {
        status: "error";
        error: string;
      };
  clickhouse:
    | {
        status: "ok";
        latencyMs: number;
        version: string;
        hasEventsLast3m: boolean;
        eventsLast1h: number;
        unfinishedMutations: number;
        failingMutations: number;
      }
    | {
        status: "error";
        error: string;
      };
  redis:
    | {
        status: "ok";
        latencyMs: number;
        usedMemoryBytes: number;
        maxMemoryBytes: number | null;
        memoryPercent: number | null;
        evictedKeys: number;
        connectedClients: number;
      }
    | {
        status: "unavailable" | "error";
        error?: string;
      };
  eventPropagation: {
    enabled: boolean;
    lastRunStartedAt: string | null;
    secondsSinceLastRun: number | null;
    lastProcessedPartition: string | null;
    propagationDelaySeconds: number | null;
    thresholdSeconds: number;
    stuck: boolean;
  };
  backgroundMigrations: {
    status: "ok" | "active" | "failed" | "error";
    items: BackgroundMigrationSummaryItem[];
    error?: string;
  };
};

export type BullMqFailedJobSummary = {
  shardName: string;
  jobId: string;
  jobName: string;
  attemptsMade: number;
  finishedAt: string | null;
  failedReason: string;
};

export type BullMqQueueSummary = {
  queueName: string;
  category: "ingestion" | "evaluation" | "integrations" | "maintenance";
  shards: number;
  waiting: number;
  active: number;
  delayed: number;
  scheduled: number;
  retrying: number;
  failed: number;
  oldestWaitingAgeSeconds: number | null;
  status: "ok" | "active" | "warn" | "critical";
  recentFailures: BullMqFailedJobSummary[];
};

export type QueuesInspectionSnapshot = {
  generatedAt: string;
  status: "ok" | "unavailable" | "error";
  error?: string;
  totals: {
    queuesTotal: number;
    queuesWithBacklog: number;
    queuesWithFailures: number;
    waiting: number;
    active: number;
    delayed: number;
    scheduled: number;
    retrying: number;
    failed: number;
    maxWaitingAgeSeconds: number | null;
  };
  queues: BullMqQueueSummary[];
};

export type OpsOverviewResponse = {
  generatedAt: string;
  overallStatus: "ok" | "warn" | "critical";
  summaryText: string;
  findings: OpsFinding[];
  cluster: ClusterHealthSnapshot;
  hostStorage: StorageStatusResult;
  databaseStorage: DatabaseStorageBreakdown;
  queuesSummary: QueuesInspectionSnapshot["totals"] & {
    status: QueuesInspectionSnapshot["status"];
    topProblemQueues: BullMqQueueSummary[];
  };
};

export type OpsStorageResponse = {
  generatedAt: string;
  overallStatus: "ok" | "warn" | "critical";
  findings: OpsFinding[];
  hostStorage: StorageStatusResult;
  databaseStorage: DatabaseStorageBreakdown;
};

type OpsProjectAlertItem = {
  id: string;
  name: string;
  status: string;
  severity: string;
  view: string;
  metric: string;
  thresholdOperator: string;
  alertThreshold: string;
  warningThreshold: string | null;
  tags: string[];
  updatedAt: string;
  url: string;
};

export type OpsAlertsResponse = {
  generatedAt: string;
  projectId: string | null;
  alerts: OpsProjectAlertItem[];
};
