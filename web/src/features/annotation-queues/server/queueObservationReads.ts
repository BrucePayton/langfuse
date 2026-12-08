import {
  getObservationById,
  getObservationByIdFromEventsTable,
} from "@langfuse/shared/src/server";
import { env } from "@/src/env.mjs";
import { shouldUseV4EventsReadPath } from "@/src/features/events/lib/v4Rollout";

// Observation-typed queue items must resolve through the events table whenever
// the deployment reads from it: always in events_only, and in dual mode once
// the operator opted into the preview read path.
export const readObservationItemsFromEvents = shouldUseV4EventsReadPath({
  v4WriteMode: env.LANGFUSE_MIGRATION_V4_WRITE_MODE,
  allowPreviewOptIn: env.LANGFUSE_MIGRATION_V4_ALLOW_PREVIEW_OPT_IN === "true",
});

export function getQueueObservation(projectId: string, id: string) {
  return readObservationItemsFromEvents
    ? getObservationByIdFromEventsTable({ projectId, id })
    : // eslint-disable-next-line @typescript-eslint/no-deprecated
      getObservationById({ projectId, id });
}
