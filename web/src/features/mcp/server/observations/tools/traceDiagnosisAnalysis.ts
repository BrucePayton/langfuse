export type TraceDiagnosisObservationInput = {
  id: string;
  startTime: Date;
  endTime?: Date | null;
  parentObservationId?: string | null;
  type: string;
  level?: string | null;
  latency?: number | null;
  timeToFirstToken?: number | null;
  totalCost?: number | null;
  promptName?: string | null;
  promptVersion?: number | null;
};

type IntervalWithRef = {
  startMs: number;
  endMs: number;
  startObsId: string;
  endObsId: string;
};

const MAX_EVIDENCE = 5;
const MIN_IDLE_GAP_MS = 1000;

function resolveEndMs(item: TraceDiagnosisObservationInput): number {
  const startMs = item.startTime.getTime();
  if (item.endTime instanceof Date) {
    return Math.max(startMs, item.endTime.getTime());
  }
  if (item.latency != null && Number.isFinite(item.latency)) {
    return Math.max(startMs, Math.round(startMs + item.latency * 1000));
  }
  return startMs;
}

function mergeIntervals(intervals: IntervalWithRef[]): IntervalWithRef[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs,
  );
  const merged: IntervalWithRef[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i];
    const last = merged[merged.length - 1];
    if (curr.startMs <= last.endMs) {
      if (curr.endMs > last.endMs) {
        last.endMs = curr.endMs;
        last.endObsId = curr.endObsId;
      }
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function findErrorEvidence<T extends TraceDiagnosisObservationInput>(
  observations: T[],
): { leafOrPrimaryErrors: T[]; totalErrorCount: number } {
  const byId = new Map(observations.map((item) => [item.id, item]));
  const errors = observations
    .filter((item) => item.level === "ERROR")
    .sort(
      (a, b) =>
        a.startTime.getTime() - b.startTime.getTime() ||
        a.id.localeCompare(b.id),
    );
  const ancestors = new Set<string>();

  for (const error of errors) {
    const visited = new Set([error.id]);
    let parentId = error.parentObservationId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      ancestors.add(parentId);
      parentId = byId.get(parentId)?.parentObservationId ?? null;
    }
  }

  const leafErrors = errors.filter((error) => !ancestors.has(error.id));
  return {
    leafOrPrimaryErrors: (leafErrors.length ? leafErrors : errors).slice(
      0,
      MAX_EVIDENCE,
    ),
    totalErrorCount: errors.length,
  };
}

/** Pure structural and timing diagnosis without raw input, output, or statusMessage text. */
export function analyzeTraceObservations<
  T extends TraceDiagnosisObservationInput,
>(observations: T[]) {
  const { leafOrPrimaryErrors, totalErrorCount } =
    findErrorEvidence(observations);

  const allIntervals: IntervalWithRef[] = observations.map((item) => ({
    startMs: item.startTime.getTime(),
    endMs: resolveEndMs(item),
    startObsId: item.id,
    endObsId: item.id,
  }));
  const mergedAll = mergeIntervals(allIntervals);
  const traceStartMs = mergedAll[0]?.startMs ?? null;
  const traceEndMs =
    mergedAll.length > 0 ? mergedAll[mergedAll.length - 1].endMs : null;
  const traceWallClockMs =
    traceStartMs !== null && traceEndMs !== null
      ? Math.max(0, traceEndMs - traceStartMs)
      : 0;
  const activeWallClockMs = mergedAll.reduce(
    (sum, seg) => sum + Math.max(0, seg.endMs - seg.startMs),
    0,
  );
  const idleWallClockMs = Math.max(0, traceWallClockMs - activeWallClockMs);

  const idleGaps: Array<{
    startTime: string;
    endTime: string;
    durationMs: number;
    afterObservationId: string;
    beforeObservationId: string;
  }> = [];
  for (let i = 1; i < mergedAll.length; i += 1) {
    const prev = mergedAll[i - 1];
    const next = mergedAll[i];
    const gapMs = next.startMs - prev.endMs;
    if (gapMs >= MIN_IDLE_GAP_MS) {
      idleGaps.push({
        startTime: new Date(prev.endMs).toISOString(),
        endTime: new Date(next.startMs).toISOString(),
        durationMs: gapMs,
        afterObservationId: prev.endObsId,
        beforeObservationId: next.startObsId,
      });
    }
  }
  idleGaps.sort((a, b) => b.durationMs - a.durationMs);

  const byTypeGroups = new Map<string, T[]>();
  for (const item of observations) {
    const list = byTypeGroups.get(item.type) ?? [];
    list.push(item);
    byTypeGroups.set(item.type, list);
  }

  const byType = [...byTypeGroups.entries()]
    .map(([type, items]) => {
      const mergedType = mergeIntervals(
        items.map((item) => ({
          startMs: item.startTime.getTime(),
          endMs: resolveEndMs(item),
          startObsId: item.id,
          endObsId: item.id,
        })),
      );
      const wallClockMs = mergedType.reduce(
        (sum, seg) => sum + Math.max(0, seg.endMs - seg.startMs),
        0,
      );
      const sumLatencyMs = Math.round(
        items.reduce(
          (sum, item) =>
            sum + (item.latency != null ? item.latency * 1000 : 0),
          0,
        ),
      );
      const ttftValues = items
        .map((item) =>
          item.timeToFirstToken != null ? item.timeToFirstToken * 1000 : null,
        )
        .filter((v): v is number => v !== null && Number.isFinite(v));

      return {
        type,
        count: items.length,
        errorCount: items.filter((item) => item.level === "ERROR").length,
        wallClockMs,
        sumLatencyMs,
        avgConcurrency:
          wallClockMs > 0
            ? Number((sumLatencyMs / wallClockMs).toFixed(2))
            : null,
        avgTimeToFirstTokenMs:
          ttftValues.length > 0
            ? Math.round(
                ttftValues.reduce((s, v) => s + v, 0) / ttftValues.length,
              )
            : null,
      };
    })
    .sort((a, b) => b.wallClockMs - a.wallClockMs || b.count - a.count);

  let costSum = 0;
  let hasCost = false;
  for (const item of observations) {
    if (item.totalCost != null && Number.isFinite(item.totalCost)) {
      costSum += item.totalCost;
      hasCost = true;
    }
  }

  const findings: Array<{
    code: string;
    severity: "error" | "warn" | "info";
    summary: string;
    observationIds?: string[];
  }> = [];

  if (leafOrPrimaryErrors.length > 0) {
    findings.push({
      code: "leaf_errors",
      severity: "error",
      summary: `Found ${totalErrorCount} ERROR observation(s); ${leafOrPrimaryErrors.length} root-cause leaf error(s) isolated.`,
      observationIds: leafOrPrimaryErrors.map((e) => e.id),
    });
  }

  const siblingFailures = new Map<string, T[]>();
  for (const item of observations) {
    if (item.level !== "ERROR") continue;
    const key = `${item.parentObservationId ?? "root"}::${item.type}`;
    const list = siblingFailures.get(key) ?? [];
    list.push(item);
    siblingFailures.set(key, list);
  }
  for (const group of siblingFailures.values()) {
    if (group.length >= 2) {
      findings.push({
        code: "repeated_sibling_errors",
        severity: "warn",
        summary: `${group.length} sibling ${group[0].type} observations failed under the same parent (likely retries without recovery).`,
        observationIds: group.slice(0, MAX_EVIDENCE).map((e) => e.id),
      });
    }
  }

  const unclosed = observations.filter(
    (item) => item.endTime == null && item.latency == null,
  );
  if (unclosed.length > 0) {
    findings.push({
      code: "unclosed_observations",
      severity: "warn",
      summary: `${unclosed.length} observation(s) have no endTime or latency (in-flight or dropped before completion).`,
      observationIds: unclosed.slice(0, MAX_EVIDENCE).map((u) => u.id),
    });
  }

  if (
    idleWallClockMs >= MIN_IDLE_GAP_MS &&
    traceWallClockMs > 0 &&
    idleWallClockMs / traceWallClockMs >= 0.25
  ) {
    findings.push({
      code: "idle_gaps_detected",
      severity: "warn",
      summary: `${idleWallClockMs}ms (${Math.round((idleWallClockMs / traceWallClockMs) * 100)}% of trace wall-clock) had no recorded active observation.`,
    });
  }

  if (byType[0] && byType[0].wallClockMs > 0) {
    findings.push({
      code: "dominant_stage",
      severity: "info",
      summary: `${byType[0].type} accounted for ${byType[0].wallClockMs}ms across ${byType[0].count} observation(s).`,
    });
  }

  return {
    leafOrPrimaryErrors,
    totalErrorCount,
    activity: {
      traceWallClockMs,
      activeWallClockMs,
      idleWallClockMs,
      totalCost: hasCost ? Number(costSum.toFixed(6)) : null,
      byType,
      idleGaps: idleGaps.slice(0, MAX_EVIDENCE),
    },
    findings,
  };
}
