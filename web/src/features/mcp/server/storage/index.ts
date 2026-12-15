import { z } from "zod";
import { env } from "@/src/env.mjs";
import {
  getOpsOverview,
  getOpsQueues,
  getOpsStorageStatus,
} from "@/src/features/ops-inspect/server/service";
import { __dangerouslySkipAuthz } from "@/src/features/public-api/server/enforceAuth";
import { defineTool } from "../../core/define-tool";
import { runMcpTool } from "../../core/run-mcp-tool";
import type { McpFeatureModule } from "../tools";
import { readStorageStatus } from "./status";

const getStorageStatusSchema = z.object({
  includeDatabaseBreakdown: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "When true, also queries live ClickHouse (system.disks, system.parts, system.mutations) and Postgres (pg_database_size, top user tables) storage breakdown.",
    ),
});

const [getStorageStatusTool, handleGetStorageStatus] = defineTool({
  name: "getStorageStatus",
  description:
    "Read the latest host storage sample and optional database table breakdown for this self-hosted Langfuse deployment. Reports total filesystem usage, per-volume Docker allocation (volumeBreakdown), configurable warn/critical thresholds, 24h growth rate with estimated days to full, and optional ClickHouse/Postgres table sizes.",
  // The feature gate checks the operating project against server configuration.
  action: __dangerouslySkipAuthz,
  baseSchema: getStorageStatusSchema,
  inputSchema: getStorageStatusSchema,
  handler: async (input, context) =>
    runMcpTool({
      spanName: "mcp.storage.status",
      context,
      fn: async () => {
        if (!input.includeDatabaseBreakdown) {
          return await readStorageStatus();
        }
        const fullStorage = await getOpsStorageStatus({
          includeDatabaseBreakdown: true,
          includeHistory: true,
        });
        if (fullStorage.hostStorage.status === "unavailable") {
          return {
            status: "unavailable" as const,
            overallStatus: fullStorage.overallStatus,
            findings: fullStorage.findings,
            databaseStorage: fullStorage.databaseStorage,
          };
        }
        return {
          ...fullStorage.hostStorage,
          overallStatus: fullStorage.overallStatus,
          findings: fullStorage.findings,
          databaseStorage: fullStorage.databaseStorage,
        };
      },
    }),
  annotations: { readOnlyHint: true },
});

const inspectDeploymentSchema = z.object({
  full: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Return uncompacted history and full error messages (up to 2000 chars) instead of compact diagnosis defaults.",
    ),
});

const [inspectDeploymentTool, handleInspectDeployment] = defineTool({
  name: "inspectDeployment",
  description:
    "Primary read-only operational diagnosis tool for this self-hosted Langfuse deployment. Read summaryText and severity-ordered findings first: checks Postgres connections/processes, ClickHouse ingestion freshness and mutations, Redis memory/evictions, host & database storage capacity/growth, v4 event propagation lag, background migrations, and BullMQ queue backlogs in one call.",
  action: __dangerouslySkipAuthz,
  baseSchema: inspectDeploymentSchema,
  inputSchema: inspectDeploymentSchema,
  handler: async (input, context) =>
    runMcpTool({
      spanName: "mcp.storage.inspect_deployment",
      context,
      fn: () => getOpsOverview({ full: input.full }),
    }),
  annotations: { readOnlyHint: true },
});

const inspectQueuesSchema = z.object({
  state: z
    .enum(["problem", "active", "all"])
    .optional()
    .default("problem")
    .describe(
      "Filter queues: 'problem' (warn/critical queues with failed jobs, backoff retries, or slow backlog), 'active' (any queue with in-flight/waiting/retrying/initial-delayed/failed jobs, excluding idle cron schedulers), or 'all'.",
    ),
  search: z
    .string()
    .max(120)
    .optional()
    .default("")
    .describe(
      "Filter by queue name or category (ingestion, evaluation, integrations, maintenance).",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(30)
    .describe("Maximum number of queues to return."),
  full: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Return longer failedReason strings (up to 2000 chars instead of 400 chars).",
    ),
});

const [inspectQueuesTool, handleInspectQueues] = defineTool({
  name: "inspectQueues",
  description:
    "Inspect BullMQ background queues in Redis (read-only, no job payload reads). Separates total `delayed` jobs into `scheduled` (healthy next-tick cron scheduler placeholders) vs `retrying` (failed jobs waiting in backoff with attemptsMade > 0), alongside active, waiting, and failed counts, oldest waiting job age, and sanitized failedReason summaries for recent DLQ failures.",
  action: __dangerouslySkipAuthz,
  baseSchema: inspectQueuesSchema,
  inputSchema: inspectQueuesSchema,
  handler: async (input, context) =>
    runMcpTool({
      spanName: "mcp.storage.inspect_queues",
      context,
      fn: () =>
        getOpsQueues({
          state: input.state,
          search: input.search,
          limit: input.limit,
          full: input.full,
        }),
    }),
  annotations: { readOnlyHint: true },
});

export const storageFeature = {
  name: "storage",
  description:
    "Inspect self-hosted deployment health, storage capacity, database tables, and background queues",
  isEnabled: (context) =>
    context.inAppAgent === undefined &&
    context.projectId === env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID,
  tools: [
    { definition: inspectDeploymentTool, handler: handleInspectDeployment },
    { definition: getStorageStatusTool, handler: handleGetStorageStatus },
    { definition: inspectQueuesTool, handler: handleInspectQueues },
  ],
} as const satisfies McpFeatureModule;
