import { readFile } from "node:fs/promises";
import { z } from "zod";

const snapshotPath = "/var/lib/langfuse-storage-monitor/status.json";
const staleAfterMs = 30 * 60 * 1000;
const volume = z.enum([
  "langfuse_postgres_data",
  "langfuse_clickhouse_data",
  "langfuse_clickhouse_logs",
  "langfuse_minio_data",
  "langfuse_redis_data",
]);
const snapshotSchema = z.object({
  sampledAt: z.iso.datetime(),
  thresholdPercent: z.literal(50),
  filesystems: z
    .array(
      z.object({
        volumes: z.array(volume).min(1).max(5),
        capacityBytes: z.int().positive(),
        usedBytes: z.int().nonnegative(),
        projectBytes: z.int().nonnegative(),
      }),
    )
    .min(1)
    .max(5),
});

export async function readStorageStatus(path = snapshotPath, now = Date.now()) {
  try {
    const snapshot = snapshotSchema.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
    const filesystems = snapshot.filesystems.map((filesystem) => {
      const { capacityBytes, usedBytes, projectBytes } = filesystem;
      const alertReasons = [];
      if (usedBytes >= capacityBytes / 2) alertReasons.push("filesystem_usage");
      if (projectBytes >= capacityBytes / 2)
        alertReasons.push("project_volume_usage");
      return {
        ...filesystem,
        usedPercent: (usedBytes / capacityBytes) * 100,
        projectPercent: (projectBytes / capacityBytes) * 100,
        alertReasons,
      };
    });
    const ageMs = now - Date.parse(snapshot.sampledAt);
    let status = "ok";
    if (ageMs > staleAfterMs || ageMs < 0) {
      status = "stale";
    } else if (
      filesystems.some(({ alertReasons }) => alertReasons.length > 0)
    ) {
      status = "alert";
    }
    return { ...snapshot, status, filesystems };
  } catch {
    return { status: "unavailable" };
  }
}
