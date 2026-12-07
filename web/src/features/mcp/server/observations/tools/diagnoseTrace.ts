import { isoDateTime } from "@langfuse/shared";
import {
  buildObservationUrl,
  getObservationsV2FromEventsTableForPublicApi,
} from "@langfuse/shared/src/server";
import { z } from "zod";
import { observationRefs } from "@/src/features/audit-logs/server/auditedQuery";
import { clampToDataAccessDays } from "@/src/features/entitlements/server/hasEntitlementLimit";
import { RateLimitService } from "@/src/features/public-api/server/RateLimitService";
import { MCP_CLICKHOUSE_SETTINGS } from "../../../core/clickhouse-settings";
import { defineTool } from "../../../core/define-tool";
import { runMcpTool } from "../../../core/run-mcp-tool";
import { buildStartTimeFilters } from "../filter-schema";
import { getProjectionFieldGroups } from "../schema";
import {
  analyzeTraceObservations,
  type TraceDiagnosisObservationInput,
} from "./traceDiagnosisAnalysis";

const MAX_OBSERVATIONS = 100;
const MAX_EVIDENCE = 5;
const MAX_RANGE_MS = 14 * 24 * 60 * 60 * 1000;
const fields = getProjectionFieldGroups([
  "id",
  "startTime",
  "endTime",
  "parentObservationId",
  "type",
  "level",
  "latency",
  "timeToFirstToken",
  "totalCost",
  "promptName",
  "promptVersion",
]);

const baseSchema = z.object({
  traceId: z
    .string()
    .trim()
    .min(1)
    .describe("Trace ID in the current project."),
  fromStartTime: isoDateTime({ offset: true }).describe(
    "Inclusive lower bound for observation start times, with timezone.",
  ),
  toStartTime: isoDateTime({ offset: true }).describe(
    "Exclusive upper bound for observation start times, with timezone.",
  ),
});

const inputSchema = baseSchema.refine(
  ({ fromStartTime, toStartTime }) => {
    const elapsed = Date.parse(toStartTime) - Date.parse(fromStartTime);
    return elapsed > 0 && elapsed <= MAX_RANGE_MS;
  },
  {
    path: ["toStartTime"],
    message:
      "diagnoseTrace requires fromStartTime before toStartTime with a maximum range of 14 days (336 elapsed hours).",
  },
);

export const [diagnoseTraceTool, handleDiagnoseTrace] = defineTool({
  name: "diagnoseTrace",
  description:
    "Summarize a known trace in the current Langfuse project. Supply an explicit time window of at most 14 days. Reports time breakdown by observation type (wall-clock, concurrency, average TTFT), unexplained idle gaps between spans, severity-ordered structural findings (leaf errors, repeated sibling retries, unclosed spans), slow observations, and prompt versions from up to 100 observations without raw input, output, or error text. Follow evidence links or call getObservation for authorized details.",
  baseSchema,
  inputSchema,
  action: "traces:read",
  accessAudit: { resourceType: "observation", action: "list" },
  annotations: { readOnlyHint: true },
  handler: async (input, context, audit) =>
    await runMcpTool({
      spanName: "mcp.observations.diagnose_trace",
      context,
      fn: async () => {
        const { traceId, fromStartTime, toStartTime } = input;
        const { effectiveFromTimestamp, accessFloor } = clampToDataAccessDays({
          plan: context.plan,
          fromTimestamp: fromStartTime,
        });
        const records =
          await RateLimitService.getInstance().withMcpQueryCooldown(
            context.projectId,
            () =>
              getObservationsV2FromEventsTableForPublicApi(
                {
                  projectId: context.projectId,
                  traceId,
                  page: 0,
                  limit: MAX_OBSERVATIONS,
                  fromStartTime: effectiveFromTimestamp?.toISOString(),
                  toStartTime,
                  advancedFilters: accessFloor
                    ? buildStartTimeFilters({
                        fromStartTime: effectiveFromTimestamp,
                        toStartTime,
                      })
                    : undefined,
                  fields,
                },
                { clickhouseSettings: MCP_CLICKHOUSE_SETTINGS },
              ),
          );
        const observations = records.slice(0, MAX_OBSERVATIONS);
        audit.refs(observationRefs(observations));
        audit.count(observations.length);

        const analysis = analyzeTraceObservations(observations);

        const toEvidence = (item: TraceDiagnosisObservationInput) => ({
          observationId: item.id,
          type: item.type,
          startTime: item.startTime.toISOString(),
          latencyMs: item.latency == null ? null : item.latency * 1000,
          timeToFirstTokenMs:
            item.timeToFirstToken == null
              ? null
              : Math.round(item.timeToFirstToken * 1000),
          url: buildObservationUrl({
            projectId: context.projectId,
            traceId,
            observationId: item.id,
          }),
        });
        const errorEvidence = analysis.leafOrPrimaryErrors.map(toEvidence);
        const slowObservations = observations
          .filter((item) => item.latency != null)
          .sort((a, b) => (b.latency ?? 0) - (a.latency ?? 0))
          .slice(0, MAX_EVIDENCE)
          .map(toEvidence);
        const promptVersions = new Map<
          string,
          { name: string; version: number }
        >();
        for (const item of observations) {
          if (item.promptName && item.promptVersion != null) {
            promptVersions.set(
              JSON.stringify([item.promptName, item.promptVersion]),
              {
                name: item.promptName,
                version: item.promptVersion,
              },
            );
          }
        }

        let status = "no_data";
        if (errorEvidence.length > 0) {
          status = "error_observed";
        } else if (observations.length > 0) {
          status = "no_explicit_error";
        }

        return {
          traceId,
          status,
          observationsExamined: observations.length,
          truncated: records.length > MAX_OBSERVATIONS,
          errorCount: analysis.totalErrorCount,
          findings: analysis.findings,
          activity: analysis.activity,
          errorEvidence,
          slowObservations,
          promptVersions: [...promptVersions.values()],
        };
      },
    }),
});
