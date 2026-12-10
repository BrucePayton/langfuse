import { readFile } from "node:fs/promises";
import { z } from "zod";

const snapshotPath = "/var/lib/langfuse-storage-monitor/status.json";
const staleAfterMs = 30 * 60 * 1000;
const minGrowthWindowSeconds = 5 * 60;

const STORAGE_VOLUME_NAMES = [
  "langfuse_postgres_data",
  "langfuse_clickhouse_data",
  "langfuse_clickhouse_logs",
  "langfuse_minio_data",
  "langfuse_redis_data",
] as const;

type StorageVolumeName = (typeof STORAGE_VOLUME_NAMES)[number];

const volumeSet = new Set<string>(STORAGE_VOLUME_NAMES);
const volumeSchema = z.enum(STORAGE_VOLUME_NAMES);

const historyEntrySchema = z.object({
  sampledAt: z.iso.datetime(),
  filesystems: z
    .array(
      z.object({
        volumes: z.array(volumeSchema).min(1).max(5),
        capacityBytes: z.int().positive(),
        usedBytes: z.int().nonnegative(),
        projectBytes: z.int().nonnegative(),
        inodesTotal: z.int().positive().optional(),
        inodesUsed: z.int().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(5),
});

const snapshotSchema = z.object({
  sampledAt: z.iso.datetime(),
  thresholdPercent: z.int().min(1).max(100),
  warnPercent: z.int().min(1).max(100).optional(),
  criticalPercent: z.int().min(1).max(100).optional(),
  filesystems: z
    .array(
      z.object({
        volumes: z.array(volumeSchema).min(1).max(5),
        volumeBytes: z.record(z.string(), z.int().nonnegative()).optional(),
        capacityBytes: z.int().positive(),
        usedBytes: z.int().nonnegative(),
        projectBytes: z.int().nonnegative(),
        inodesTotal: z.int().positive().optional(),
        inodesUsed: z.int().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(5),
  history: z.array(historyEntrySchema).max(192).optional(),
});

type StorageAlertReason =
  | "filesystem_usage"
  | "project_volume_usage"
  | "filesystem_inode_usage";
type StorageFilesystemSeverity = "ok" | "warn" | "critical";
type StorageSnapshotStatus = "ok" | "alert" | "stale" | "unavailable";
type StorageSnapshotSeverity =
  | "ok"
  | "warn"
  | "critical"
  | "stale"
  | "unavailable";

type StorageVolumeBreakdownItem = {
  volume: StorageVolumeName;
  bytes: number;
  percentOfCapacity: number;
  percentOfProject: number;
};

type StorageGrowthProjection = {
  windowSeconds: number;
  usedGrowthBytesPerHour: number;
  projectGrowthBytesPerHour: number;
  estimatedDaysToCritical: number | null;
  estimatedDaysToFull: number | null;
};

export type StorageFilesystemStatus = {
  volumes: StorageVolumeName[];
  volumeBytes: Partial<Record<StorageVolumeName, number>>;
  volumeBreakdown: StorageVolumeBreakdownItem[];
  capacityBytes: number;
  usedBytes: number;
  projectBytes: number;
  usedPercent: number;
  projectPercent: number;
  inodesTotal: number | null;
  inodesUsed: number | null;
  inodesUsedPercent: number | null;
  severity: StorageFilesystemSeverity;
  alertReasons: StorageAlertReason[];
  growth: StorageGrowthProjection | null;
};

export type StorageHistoryPoint = z.infer<typeof historyEntrySchema>;

export type StorageStatusResult =
  | { status: "unavailable" }
  | {
      status: Exclude<StorageSnapshotStatus, "unavailable">;
      severity: Exclude<StorageSnapshotSeverity, "unavailable">;
      sampledAt: string;
      ageSeconds: number;
      thresholdPercent: number;
      warnPercent: number;
      criticalPercent: number;
      filesystems: StorageFilesystemStatus[];
      history: StorageHistoryPoint[];
    };

function volumeGroupKey(volumes: readonly string[]): string {
  return [...volumes].sort().join(",");
}

function computeGrowth(params: {
  currentSampledAtMs: number;
  filesystem: {
    volumes: StorageVolumeName[];
    capacityBytes: number;
    usedBytes: number;
    projectBytes: number;
  };
  criticalPercent: number;
  history: StorageHistoryPoint[];
}): StorageGrowthProjection | null {
  const { currentSampledAtMs, filesystem, criticalPercent, history } = params;
  const targetKey = volumeGroupKey(filesystem.volumes);

  let baseline: {
    sampledAtMs: number;
    usedBytes: number;
    projectBytes: number;
  } | null = null;

  for (const entry of history) {
    const entryMs = Date.parse(entry.sampledAt);
    if (
      Number.isNaN(entryMs) ||
      currentSampledAtMs - entryMs < minGrowthWindowSeconds * 1000
    ) {
      continue;
    }
    const matched = entry.filesystems.find(
      (candidate) => volumeGroupKey(candidate.volumes) === targetKey,
    );
    if (!matched) continue;
    if (!baseline || entryMs < baseline.sampledAtMs) {
      baseline = {
        sampledAtMs: entryMs,
        usedBytes: matched.usedBytes,
        projectBytes: matched.projectBytes,
      };
    }
  }

  if (!baseline) return null;

  const windowSeconds = Math.round(
    (currentSampledAtMs - baseline.sampledAtMs) / 1000,
  );
  if (windowSeconds < minGrowthWindowSeconds) return null;

  const usedGrowthBytesPerHour = Math.round(
    ((filesystem.usedBytes - baseline.usedBytes) * 3600) / windowSeconds,
  );
  const projectGrowthBytesPerHour = Math.round(
    ((filesystem.projectBytes - baseline.projectBytes) * 3600) / windowSeconds,
  );
  const effectiveHourlyGrowth = Math.max(
    usedGrowthBytesPerHour,
    projectGrowthBytesPerHour,
  );

  const criticalLimitBytes = (filesystem.capacityBytes * criticalPercent) / 100;
  const currentDominantBytes = Math.max(
    filesystem.usedBytes,
    filesystem.projectBytes,
  );
  const remainingToCritical = criticalLimitBytes - currentDominantBytes;
  const remainingToFull = filesystem.capacityBytes - filesystem.usedBytes;

  const estimatedDaysToCritical =
    effectiveHourlyGrowth > 0 && remainingToCritical > 0
      ? Number((remainingToCritical / (effectiveHourlyGrowth * 24)).toFixed(1))
      : null;

  const estimatedDaysToFull =
    usedGrowthBytesPerHour > 0 && remainingToFull > 0
      ? Number((remainingToFull / (usedGrowthBytesPerHour * 24)).toFixed(1))
      : null;

  return {
    windowSeconds,
    usedGrowthBytesPerHour,
    projectGrowthBytesPerHour,
    estimatedDaysToCritical,
    estimatedDaysToFull,
  };
}

export async function readStorageStatus(
  path = snapshotPath,
  now = Date.now(),
): Promise<StorageStatusResult> {
  try {
    const snapshot = snapshotSchema.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
    const warnPercent = snapshot.warnPercent ?? snapshot.thresholdPercent;
    const criticalPercent = Math.max(
      warnPercent,
      snapshot.criticalPercent ?? 80,
    );
    const sampledAtMs = Date.parse(snapshot.sampledAt);
    const history = snapshot.history ?? [];

    const filesystems: StorageFilesystemStatus[] = snapshot.filesystems.map(
      (filesystem) => {
        const { capacityBytes, usedBytes, projectBytes } = filesystem;
        const inodesTotal =
          filesystem.inodesTotal !== undefined &&
          filesystem.inodesUsed !== undefined &&
          filesystem.inodesUsed <= filesystem.inodesTotal
            ? filesystem.inodesTotal
            : null;
        const inodesUsed =
          inodesTotal !== null ? (filesystem.inodesUsed ?? null) : null;
        const inodesUsedPercent =
          inodesTotal !== null && inodesUsed !== null
            ? (inodesUsed / inodesTotal) * 100
            : null;

        const alertReasons: StorageAlertReason[] = [];
        if (usedBytes * 100 >= capacityBytes * warnPercent) {
          alertReasons.push("filesystem_usage");
        }
        if (projectBytes * 100 >= capacityBytes * warnPercent) {
          alertReasons.push("project_volume_usage");
        }
        if (
          inodesTotal !== null &&
          inodesUsed !== null &&
          inodesUsed * 100 >= inodesTotal * warnPercent
        ) {
          alertReasons.push("filesystem_inode_usage");
        }

        const isInodeCritical =
          inodesTotal !== null &&
          inodesUsed !== null &&
          inodesUsed * 100 >= inodesTotal * criticalPercent;

        let severity: StorageFilesystemSeverity = "ok";
        if (
          usedBytes * 100 >= capacityBytes * criticalPercent ||
          projectBytes * 100 >= capacityBytes * criticalPercent ||
          isInodeCritical
        ) {
          severity = "critical";
        } else if (alertReasons.length > 0) {
          severity = "warn";
        }

        const sanitizedVolumeBytes: Partial<Record<StorageVolumeName, number>> =
          {};
        for (const [key, bytes] of Object.entries(
          filesystem.volumeBytes ?? {},
        )) {
          if (
            volumeSet.has(key) &&
            filesystem.volumes.includes(key as StorageVolumeName)
          ) {
            sanitizedVolumeBytes[key as StorageVolumeName] = bytes;
          }
        }

        const volumeBreakdown: StorageVolumeBreakdownItem[] = Object.entries(
          sanitizedVolumeBytes,
        )
          .map(([vol, bytes]) => ({
            volume: vol as StorageVolumeName,
            bytes: bytes ?? 0,
            percentOfCapacity: Number(
              (((bytes ?? 0) / capacityBytes) * 100).toFixed(2),
            ),
            percentOfProject:
              projectBytes > 0
                ? Number((((bytes ?? 0) / projectBytes) * 100).toFixed(2))
                : 0,
          }))
          .sort(
            (a, b) => b.bytes - a.bytes || a.volume.localeCompare(b.volume),
          );

        return {
          volumes: filesystem.volumes,
          volumeBytes: sanitizedVolumeBytes,
          volumeBreakdown,
          capacityBytes,
          usedBytes,
          projectBytes,
          usedPercent: (usedBytes / capacityBytes) * 100,
          projectPercent: (projectBytes / capacityBytes) * 100,
          inodesTotal,
          inodesUsed,
          inodesUsedPercent,
          severity,
          alertReasons,
          growth: computeGrowth({
            currentSampledAtMs: sampledAtMs,
            filesystem,
            criticalPercent,
            history,
          }),
        };
      },
    );

    const ageMs = now - sampledAtMs;
    let status: Exclude<StorageSnapshotStatus, "unavailable"> = "ok";
    let severity: Exclude<StorageSnapshotSeverity, "unavailable"> = "ok";

    if (ageMs > staleAfterMs || ageMs < 0) {
      status = "stale";
      severity = "stale";
    } else if (filesystems.some((fs) => fs.severity === "critical")) {
      status = "alert";
      severity = "critical";
    } else if (filesystems.some((fs) => fs.alertReasons.length > 0)) {
      status = "alert";
      severity = "warn";
    }

    return {
      sampledAt: snapshot.sampledAt,
      ageSeconds: Math.max(0, Math.round(ageMs / 1000)),
      thresholdPercent: warnPercent,
      warnPercent,
      criticalPercent,
      status,
      severity,
      filesystems,
      history,
    };
  } catch {
    return { status: "unavailable" };
  }
}
