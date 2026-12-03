import { z } from "zod";
import { env } from "@/src/env.mjs";
import { __dangerouslySkipAuthz } from "@/src/features/public-api/server/enforceAuth";
import { defineTool } from "../../core/define-tool";
import { runMcpTool } from "../../core/run-mcp-tool";
import type { McpFeatureModule } from "../tools";
import { readStorageStatus } from "./status";

const inputSchema = z.object({});

const [getStorageStatusTool, handleGetStorageStatus] = defineTool({
  name: "getStorageStatus",
  description:
    "Read the latest host storage sample for this self-hosted Langfuse deployment. Reports total filesystem usage and Langfuse volume usage separately. Either reaching 50% triggers an alert. Stale or unavailable samples cannot confirm current storage health.",
  // The feature gate checks the operating project against server configuration.
  action: __dangerouslySkipAuthz,
  baseSchema: inputSchema,
  inputSchema,
  handler: async (_input, context) =>
    runMcpTool({
      spanName: "mcp.storage.status",
      context,
      fn: () => readStorageStatus(),
    }),
  annotations: { readOnlyHint: true },
});

export const storageFeature = {
  name: "storage",
  description: "Check the self-hosted deployment's storage usage",
  isEnabled: (context) =>
    context.inAppAgent === undefined &&
    context.projectId === env.LANGFUSE_STORAGE_MONITOR_PROJECT_ID,
  tools: [
    { definition: getStorageStatusTool, handler: handleGetStorageStatus },
  ],
} as const satisfies McpFeatureModule;
