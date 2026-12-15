import type { StorageStatusResult } from "@/src/features/mcp/server/storage/status";
import type {
  ClusterHealthSnapshot,
  DatabaseStorageBreakdown,
  OpsFinding,
  QueuesInspectionSnapshot,
} from "../types";

const SEVERITY_ORDER: Record<OpsFinding["severity"], number> = {
  critical: 3,
  warn: 2,
  info: 1,
};

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  let decimals = 2;
  if (value >= 100) {
    decimals = 0;
  } else if (value >= 10) {
    decimals = 1;
  }
  return `${value.toFixed(decimals)} ${units[unitIdx]}`;
}

export function buildStorageFindings(params: {
  hostStorage: StorageStatusResult;
  databaseStorage: DatabaseStorageBreakdown;
}): OpsFinding[] {
  const { hostStorage, databaseStorage } = params;
  const findings: OpsFinding[] = [];

  if (hostStorage.status === "unavailable") {
    findings.push({
      code: "host_storage_unavailable",
      severity: "info",
      category: "storage",
      title: "宿主机 Docker 卷快照未采集",
      detail:
        "未读取到 /var/lib/langfuse-storage-monitor/status.json（非 systemd 环境或尚未执行 install.sh）；已自动回退到 ClickHouse 与 Postgres 实时容量探针。",
      nextStep:
        "若运行在 Linux systemd 宿主机，运行 ./scripts/deploy-acr.sh 或检查 systemctl status langfuse-storage-monitor.timer。",
    });
  } else if (hostStorage.status === "stale") {
    findings.push({
      code: "host_storage_stale",
      severity: "warn",
      category: "storage",
      title: `宿主机存储快照已过期（${Math.round(hostStorage.ageSeconds / 60)} 分钟前）`,
      detail: `最近一次成功采样为 ${hostStorage.sampledAt}，超过 30 分钟有效期，无法确认当前宿主机磁盘增量。`,
      nextStep:
        "在宿主机执行 journalctl -u langfuse-storage-monitor.service 查看采样报错。",
    });
  } else {
    for (const fs of hostStorage.filesystems) {
      if (fs.severity === "ok") continue;
      const topVolume = fs.volumeBreakdown[0];
      const topHint = topVolume
        ? `，最大数据卷 ${topVolume.volume}（${formatBytesCompact(topVolume.bytes)}，占盘 ${topVolume.percentOfCapacity.toFixed(1)}%）`
        : "";
      const inodeTitleHint =
        fs.inodesUsedPercent !== null
          ? `，Inode ${fs.inodesUsedPercent.toFixed(1)}%`
          : "";
      const inodeDetailHint =
        fs.inodesUsedPercent !== null &&
        fs.inodesUsed !== null &&
        fs.inodesTotal !== null
          ? `，Inode 已用 ${fs.inodesUsed.toLocaleString()} / ${fs.inodesTotal.toLocaleString()}（${fs.inodesUsedPercent.toFixed(1)}%）`
          : "";
      const etaHint =
        fs.growth?.estimatedDaysToFull !== null &&
        fs.growth?.estimatedDaysToFull !== undefined
          ? `，按当前增速预计 ${fs.growth.estimatedDaysToFull} 天满盘`
          : "";
      const isInodeBreach = fs.alertReasons.includes("filesystem_inode_usage");
      findings.push({
        code:
          fs.severity === "critical"
            ? "host_storage_critical"
            : "host_storage_warn",
        severity: fs.severity,
        category: "storage",
        title: `宿主机存储达到 ${fs.severity === "critical" ? "严重" : "预警"}阈值（总占用 ${fs.usedPercent.toFixed(1)}%，Langfuse 卷 ${fs.projectPercent.toFixed(1)}%${inodeTitleHint}）`,
        detail: `磁盘总容量 ${formatBytesCompact(fs.capacityBytes)}，已用 ${formatBytesCompact(fs.usedBytes)}，Langfuse 卷合计 ${formatBytesCompact(fs.projectBytes)}${inodeDetailHint}${topHint}${etaHint}。`,
        nextStep: isInodeBreach
          ? "核查 MinIO 对象存储（如 events/ 前缀）海量小文件堆积并确认 mc ilm 生命周期过期规则已生效，同时清理宿主机历史日志或扩容文件系统 Inode。"
          : "查看存储页签或 getStorageStatus 的 ClickHouse / Postgres 表占用明细，清理历史日志、调整数据保留期（Data Retention）或扩容磁盘。",
      });
    }
  }

  if (databaseStorage.clickhouse.status === "ok") {
    for (const disk of databaseStorage.clickhouse.disks) {
      if (disk.usedPercent >= 80) {
        findings.push({
          code: "clickhouse_disk_critical",
          severity: "critical",
          category: "storage",
          title: `ClickHouse 磁盘 ${disk.name} 使用率达 ${disk.usedPercent.toFixed(1)}%`,
          detail: `总容量 ${formatBytesCompact(disk.totalBytes)}，剩余可用仅 ${formatBytesCompact(disk.freeBytes)}。`,
          nextStep:
            "检查 system.parts 中占用最大的表（如 observations / events_full / traces）并扩容或开启项目级 Data Retention。",
        });
      } else if (
        disk.usedPercent >= 50 &&
        hostStorage.status === "unavailable"
      ) {
        findings.push({
          code: "clickhouse_disk_warn",
          severity: "warn",
          category: "storage",
          title: `ClickHouse 磁盘 ${disk.name} 使用率达 ${disk.usedPercent.toFixed(1)}%`,
          detail: `总容量 ${formatBytesCompact(disk.totalBytes)}，已用 ${formatBytesCompact(disk.usedBytes)}，剩余 ${formatBytesCompact(disk.freeBytes)}。`,
          nextStep:
            "关注 ClickHouse Top 表体积增长趋势，提前规划磁盘水位与保留策略。",
        });
      }
    }

    const { mutations } = databaseStorage.clickhouse;
    if (mutations.failingCount > 0) {
      findings.push({
        code: "clickhouse_mutations_failing",
        severity: "warn",
        category: "database",
        title: `ClickHouse 存在 ${mutations.failingCount} 个报错中的未完成 Mutation`,
        detail: `共 ${mutations.unfinishedCount} 个未完成 Mutation，最老已持续 ${Math.round(mutations.oldestAgeSeconds / 60)} 分钟，可能阻碍后台 Merge 与空间回收。`,
        nextStep:
          "在 ClickHouse 中查询 SELECT table, mutation_id, latest_fail_reason FROM system.mutations WHERE is_done = 0 排查。",
      });
    }
  }

  findings.sort(
    (a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity],
  );
  return findings;
}

export function buildOpsDiagnosis(params: {
  cluster: ClusterHealthSnapshot;
  hostStorage: StorageStatusResult;
  databaseStorage: DatabaseStorageBreakdown;
  queues: QueuesInspectionSnapshot;
}): {
  overallStatus: "ok" | "warn" | "critical";
  findings: OpsFinding[];
  summaryText: string;
} {
  const { cluster, hostStorage, databaseStorage, queues } = params;
  const findings: OpsFinding[] = [
    ...buildStorageFindings({ hostStorage, databaseStorage }),
  ];

  if (cluster.postgres.status === "error") {
    findings.push({
      code: "postgres_unreachable",
      severity: "critical",
      category: "database",
      title: "Postgres 连接探针失败",
      detail: cluster.postgres.error,
      nextStep:
        "检查 Postgres 容器健康状态、连接串 DATABASE_URL 与连接数上限。",
    });
  } else {
    if (cluster.postgres.connectionPercent >= 90) {
      findings.push({
        code: "postgres_connections_critical",
        severity: "critical",
        category: "database",
        title: `Postgres 连接池接近耗尽（${cluster.postgres.totalConnections}/${cluster.postgres.maxConnections}，${cluster.postgres.connectionPercent}%）`,
        detail: `当前活跃查询 ${cluster.postgres.activeQueries} 个，idle in transaction ${cluster.postgres.idleInTransaction} 个。`,
        nextStep:
          "查看进程连接明细表中占用连接最多的 application_name，排查长事务或调高 max_connections / PgBouncer。",
      });
    } else if (cluster.postgres.connectionPercent >= 75) {
      findings.push({
        code: "postgres_connections_warn",
        severity: "warn",
        category: "database",
        title: `Postgres 连接占用偏高（${cluster.postgres.totalConnections}/${cluster.postgres.maxConnections}，${cluster.postgres.connectionPercent}%）`,
        detail: `活跃查询 ${cluster.postgres.activeQueries} 个，最长活跃查询 ${cluster.postgres.longestQuerySeconds}s。`,
        nextStep: "关注连接池增长与 Worker/Web 实例并发连接配置。",
      });
    }
    if (cluster.postgres.idleInTransaction >= 5) {
      findings.push({
        code: "postgres_idle_in_tx",
        severity: "warn",
        category: "database",
        title: `Postgres 存在 ${cluster.postgres.idleInTransaction} 个未提交空闲事务（idle in transaction）`,
        detail: "长未提交事务会阻塞 VACUUM 并占用连接槽位。",
        nextStep: "在进程明细表中核查对应进程的最近活动时间。",
      });
    }
  }

  if (cluster.clickhouse.status === "error") {
    findings.push({
      code: "clickhouse_unreachable",
      severity: "critical",
      category: "database",
      title: "ClickHouse 查询探针失败",
      detail: cluster.clickhouse.error,
      nextStep: "检查 ClickHouse 容器状态、CLICKHOUSE_URL 与磁盘剩余空间。",
    });
  }

  if (cluster.redis.status !== "ok") {
    findings.push({
      code: "redis_unavailable",
      severity: "critical",
      category: "redis",
      title: "Redis 不可用，异步写入与队列无法推进",
      detail: cluster.redis.error ?? "Redis 连接未就绪",
      nextStep: "检查 Redis 容器状态、REDIS_HOST / REDIS_AUTH 配置。",
    });
  } else {
    if (cluster.redis.evictedKeys > 0) {
      findings.push({
        code: "redis_evictions",
        severity: "critical",
        category: "redis",
        title: `Redis 发生键驱逐（evicted_keys=${cluster.redis.evictedKeys}）`,
        detail:
          "BullMQ 依赖 noeviction 保证队列任务不丢失，键驱逐会导致写入或评测任务静默丢失。",
        nextStep:
          "调大 Redis maxmemory 并确保 maxmemory-policy 为 noeviction。",
      });
    } else if (
      cluster.redis.memoryPercent !== null &&
      cluster.redis.memoryPercent >= 85
    ) {
      findings.push({
        code: "redis_memory_high",
        severity: "warn",
        category: "redis",
        title: `Redis 内存水位达 ${cluster.redis.memoryPercent}%`,
        detail: `已用 ${formatBytesCompact(cluster.redis.usedMemoryBytes)} / 上限 ${formatBytesCompact(cluster.redis.maxMemoryBytes ?? 0)}。`,
        nextStep: "检查队列是否有大量积压/失败任务未清理，或扩容 Redis 内存。",
      });
    }
  }

  if (cluster.eventPropagation.stuck) {
    findings.push({
      code: "event_propagation_stuck",
      severity: "critical",
      category: "pipeline",
      title: `v4 事件同步管道停滞（已 ${Math.round((cluster.eventPropagation.secondsSinceLastRun ?? 0) / 60)} 分钟未运行）`,
      detail: `上次运行于 ${cluster.eventPropagation.lastRunStartedAt ?? "未知"}，最新处理分区 ${cluster.eventPropagation.lastProcessedPartition ?? "未知"}。`,
      nextStep:
        "检查 langfuse-worker 容器是否在线、QUEUE_CONSUMER_EVENT_PROPAGATION_QUEUE_IS_ENABLED 是否开启以及 Worker 错误日志。",
    });
  }

  if (cluster.backgroundMigrations.status === "failed") {
    const failedNames = cluster.backgroundMigrations.items
      .filter((m) => m.status === "failed")
      .map((m) => m.name)
      .join(", ");
    findings.push({
      code: "background_migration_failed",
      severity: "warn",
      category: "pipeline",
      title: `后台数据迁移失败：${failedNames}`,
      detail: "部分后台迁移任务执行失败并已停止。",
      nextStep:
        "打开 /background-migrations 或队列迁移页签查看失败原因并重试。",
    });
  }

  if (queues.status === "ok") {
    const criticalQueues = queues.queues.filter((q) => q.status === "critical");
    if (criticalQueues.length > 0) {
      findings.push({
        code: "queues_critical_backlog",
        severity: "critical",
        category: "queues",
        title: `${criticalQueues.length} 个核心队列严重积压或大量失败（${criticalQueues
          .map((q) => q.queueName)
          .slice(0, 3)
          .join(", ")}）`,
        detail: `全集群排队 ${queues.totals.waiting}、运行 ${queues.totals.active}、失败 ${queues.totals.failed}，最老等待 ${queues.totals.maxWaitingAgeSeconds ?? 0}s。`,
        nextStep:
          "调用 inspectQueues 查看失败任务的 failedReason，并确认 langfuse-worker 进程与 ClickHouse/S3 写入正常。",
      });
    } else if (queues.totals.failed > 0) {
      const topFailing = queues.queues
        .filter((q) => q.failed > 0)
        .slice(0, 3)
        .map((q) => `${q.queueName}(${q.failed})`)
        .join(", ");
      findings.push({
        code: "queues_failed_jobs",
        severity: "warn",
        category: "queues",
        title: `BullMQ 存在 ${queues.totals.failed} 个失败任务（${topFailing}）`,
        detail: `涉及 ${queues.totals.queuesWithFailures} 个队列。`,
        nextStep:
          "使用 inspectQueues 或在 Inspect 队列页签点选队列查看具体报错。",
      });
    } else if (queues.totals.retrying > 0) {
      const topRetrying = queues.queues
        .filter((q) => q.retrying > 0)
        .slice(0, 3)
        .map((q) => `${q.queueName}(${q.retrying})`)
        .join(", ");
      findings.push({
        code: "queues_retrying_jobs",
        severity: "warn",
        category: "queues",
        title: `BullMQ 存在 ${queues.totals.retrying} 个失败退避重试任务（${topRetrying}）`,
        detail:
          "任务执行异常后正处于指数退避（backoff）延迟重试阶段，尚未耗尽重试次数进入失败队列（DLQ）。",
        nextStep:
          "观察重试队列是否恢复，或检查 langfuse-worker 日志定位瞬时报错原因。",
      });
    } else if (
      queues.totals.maxWaitingAgeSeconds !== null &&
      queues.totals.maxWaitingAgeSeconds >= 120
    ) {
      findings.push({
        code: "queues_waiting_slow",
        severity: "warn",
        category: "queues",
        title: `队列任务等待偏久（最老已等 ${queues.totals.maxWaitingAgeSeconds}s，待处理 ${queues.totals.waiting}）`,
        detail: "消费速率低于生产速率或 Worker 槽位繁忙。",
        nextStep: "检查 langfuse-worker 负载与下游数据库/LLM 响应耗时。",
      });
    }
  }

  findings.sort(
    (a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity],
  );

  let overallStatus: "ok" | "warn" | "critical" = "ok";
  if (findings.some((f) => f.severity === "critical")) {
    overallStatus = "critical";
  } else if (findings.some((f) => f.severity === "warn")) {
    overallStatus = "warn";
  }

  const lines: string[] = [
    `[Langfuse Inspect 诊断摘要] 状态=${overallStatus.toUpperCase()} 版本=${cluster.version} 写入模式=${cluster.writeMode} 时间=${cluster.generatedAt}`,
    `- Postgres: ${
      cluster.postgres.status === "ok"
        ? `OK (${cluster.postgres.latencyMs}ms, 连接 ${cluster.postgres.totalConnections}/${cluster.postgres.maxConnections} = ${cluster.postgres.connectionPercent}%, 库大小 ${databaseStorage.postgres.status === "ok" ? formatBytesCompact(databaseStorage.postgres.databaseBytes) : "—"})`
        : `ERROR (${cluster.postgres.error})`
    }`,
    `- ClickHouse: ${
      cluster.clickhouse.status === "ok"
        ? `OK (${cluster.clickhouse.latencyMs}ms, v${cluster.clickhouse.version}, 近1h事件=${cluster.clickhouse.eventsLast1h}, 未完成Mutation=${cluster.clickhouse.unfinishedMutations})`
        : `ERROR (${cluster.clickhouse.error})`
    }`,
    `- Redis & 队列: ${
      cluster.redis.status === "ok"
        ? `OK (${cluster.redis.latencyMs}ms, 内存=${formatBytesCompact(cluster.redis.usedMemoryBytes)}, 排队=${queues.totals.waiting}, 执行中=${queues.totals.active}, 延迟重试=${queues.totals.retrying}, 定时待触发=${queues.totals.scheduled}, 失败=${queues.totals.failed})`
        : `${cluster.redis.status.toUpperCase()} (${cluster.redis.error ?? "unavailable"})`
    }`,
    `- 宿主机存储: ${
      hostStorage.status === "unavailable"
        ? "未启用宿主机快照（使用数据库实时容量）"
        : `${hostStorage.severity.toUpperCase()} (${hostStorage.filesystems
            .map(
              (fs) =>
                `总盘 ${fs.usedPercent.toFixed(1)}% / 数据卷 ${fs.projectPercent.toFixed(1)}%${fs.inodesUsedPercent !== null ? ` / Inode ${fs.inodesUsedPercent.toFixed(1)}%` : ""}`,
            )
            .join("; ")})`
    }`,
  ];

  const actionable = findings.filter((f) => f.severity !== "info");
  if (actionable.length > 0) {
    lines.push("发现的问题（按严重度）：");
    actionable.forEach((f, idx) => {
      lines.push(
        `${idx + 1}. [${f.severity.toUpperCase()}] ${f.title} — ${f.detail} 建议：${f.nextStep}`,
      );
    });
  } else {
    lines.push("发现的问题：当前无告警或异常积压。");
  }

  return {
    overallStatus,
    findings,
    summaryText: lines.join("\n"),
  };
}
