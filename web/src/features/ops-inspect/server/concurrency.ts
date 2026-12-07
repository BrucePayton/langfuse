export class InspectBusyError extends Error {
  public readonly retryAfterSeconds = 5;

  constructor() {
    super("Inspect diagnostics busy; retry in a few seconds.");
    this.name = "InspectBusyError";
  }
}

const MAX_CONCURRENT_HEAVY_READS = 3;
let inFlightHeavyReads = 0;

export async function withOpsInspectConcurrency<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (inFlightHeavyReads >= MAX_CONCURRENT_HEAVY_READS) {
    throw new InspectBusyError();
  }
  inFlightHeavyReads += 1;
  try {
    return await operation();
  } finally {
    inFlightHeavyReads -= 1;
  }
}

export async function withProbeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
