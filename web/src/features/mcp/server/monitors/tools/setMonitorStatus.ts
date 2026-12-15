import { MonitorService } from "@langfuse/shared/monitors/server";
import { buildMonitorUrl } from "@langfuse/shared/src/server";
import { z } from "zod";

import { defineTool } from "../../../core/define-tool";
import { runMcpTool } from "../../../core/run-mcp-tool";

const SetMonitorStatusInputSchema = z.object({
  monitorId: z
    .string()
    .trim()
    .min(1)
    .describe("ID of the alert (monitor) to pause or resume."),
  status: z
    .enum(["ACTIVE", "PAUSED"])
    .describe(
      "Target operational state: ACTIVE to evaluate on schedule, PAUSED to mute.",
    ),
});

export const [setMonitorStatusTool, handleSetMonitorStatus] = defineTool({
  name: "setAlertStatus",
  description:
    "Pause or resume an alert in the current Langfuse project by setting its status to ACTIVE or PAUSED. Preserves all query, threshold, and automation settings.",
  action: "alerts:CUD",
  baseSchema: SetMonitorStatusInputSchema,
  inputSchema: SetMonitorStatusInputSchema,
  handler: async (input, context) =>
    runMcpTool({
      spanName: "mcp.monitors.set_status",
      context,
      attributes: {
        "mcp.monitor_id": input.monitorId,
        "mcp.target_status": input.status,
      },
      fn: async () => {
        const actor = { userId: context.userId ?? context.apiKeyId };
        const current = await MonitorService.getById(actor, {
          projectId: context.projectId,
          id: input.monitorId,
        });
        const updated = await MonitorService.update(actor, {
          id: current.id,
          projectId: context.projectId,
          view: current.view,
          filters: current.filters,
          metric: current.metric,
          window: current.window,
          thresholdOperator: current.thresholdOperator,
          alertThreshold: current.alertThreshold,
          warningThreshold: current.warningThreshold,
          noData: current.noData,
          renotify: current.renotify,
          name: current.name,
          tags: current.tags,
          triggerIds: current.triggerIds,
          status: input.status,
        });

        return {
          ...updated,
          previousStatus: current.status,
          url: buildMonitorUrl({
            projectId: context.projectId,
            monitorId: updated.id,
          }),
        };
      },
    }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
});
