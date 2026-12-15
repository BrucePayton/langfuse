import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { env } from "@/src/env.mjs";
import type {
  StorageFilesystemStatus,
  StorageHistoryPoint,
} from "@/src/features/mcp/server/storage/status";
import type {
  BullMqQueueSummary,
  OpsAlertsResponse,
  OpsFinding,
  OpsOverviewResponse,
  OpsStorageResponse,
  QueuesInspectionSnapshot,
} from "../types";

type InspectTab = "overview" | "storage" | "queues" | "alerts";
type QueueFilterState = "all" | "active" | "problem";

const TOKEN_STORAGE_KEY = "langfuseInspectToken";
const VALID_TABS: ReadonlyArray<InspectTab> = [
  "overview",
  "storage",
  "queues",
  "alerts",
];

function isInspectTab(value: string): value is InspectTab {
  return (VALID_TABS as ReadonlyArray<string>).includes(value);
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return "—";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  let decimals = 2;
  if (val >= 100) {
    decimals = 0;
  } else if (val >= 10) {
    decimals = 1;
  }
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "—";
  }
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${(h / 24).toFixed(1)}d`;
}

function formatAgo(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const diffSec = (Date.now() - ts) / 1000;
  if (diffSec < 2) return "刚刚";
  return `${formatDuration(diffSec)} 前`;
}

function formatClock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function statusBadgeClass(kind: string): string {
  const normalized = kind.toLowerCase();
  if (
    normalized === "ok" ||
    normalized === "finished" ||
    normalized === "active_ok"
  ) {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
  }
  if (normalized === "active" || normalized === "info") {
    return "border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-400";
  }
  if (
    normalized === "warn" ||
    normalized === "warning" ||
    normalized === "stale" ||
    normalized === "paused"
  ) {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400";
  }
  if (
    normalized === "critical" ||
    normalized === "alert" ||
    normalized === "error" ||
    normalized === "failed"
  ) {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  return "border-border bg-muted text-muted-foreground";
}

function statusLabel(kind: string): string {
  const map: Record<string, string> = {
    ok: "正常",
    warn: "预警",
    warning: "预警",
    critical: "严重",
    alert: "告警",
    stale: "快照过期",
    unavailable: "未启用",
    error: "异常",
    active: "运行中",
    queued: "排队中",
    finished: "已完成",
    failed: "失败",
    ACTIVE: "启用中",
    PAUSED: "已暂停",
    OK: "正常",
    WARNING: "预警",
    ALERT: "告警",
    UNKNOWN: "待评估",
  };
  return map[kind] ?? kind;
}

function getOverallIndicatorClass(params: {
  errorBanner: string | null;
  paused: boolean;
  overviewStatus: "ok" | "warn" | "critical" | undefined;
  storageStatus: "ok" | "warn" | "critical" | undefined;
}): string {
  if (params.errorBanner) {
    return "bg-destructive";
  }
  if (params.paused) {
    return "bg-muted-foreground";
  }
  if (
    params.overviewStatus === "critical" ||
    params.storageStatus === "critical"
  ) {
    return "bg-destructive";
  }
  if (params.overviewStatus === "warn" || params.storageStatus === "warn") {
    return "bg-amber-500";
  }
  return "bg-emerald-500";
}

function renderCapacityBarSvg(params: {
  percent: number;
  warnPercent?: number;
  criticalPercent?: number;
  severity?: "ok" | "warn" | "critical";
}) {
  const clamped = Math.max(0, Math.min(100, params.percent));
  let fillClass = "fill-blue-600 dark:fill-blue-400";
  if (params.severity === "critical") {
    fillClass = "fill-destructive";
  } else if (params.severity === "warn") {
    fillClass = "fill-amber-500";
  }

  return (
    <svg
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      className="bg-muted h-2 w-full overflow-hidden rounded"
      aria-hidden="true"
    >
      <rect x={0} y={0} width={clamped} height={8} className={fillClass} />
      {params.warnPercent !== undefined ? (
        <line
          x1={params.warnPercent}
          y1={0}
          x2={params.warnPercent}
          y2={8}
          strokeWidth={0.8}
          className="stroke-amber-500"
        />
      ) : null}
      {params.criticalPercent !== undefined ? (
        <line
          x1={params.criticalPercent}
          y1={0}
          x2={params.criticalPercent}
          y2={8}
          strokeWidth={0.8}
          className="stroke-destructive"
        />
      ) : null}
    </svg>
  );
}

function renderStorageTrendSvg(params: {
  history: StorageHistoryPoint[];
  filesystem: StorageFilesystemStatus;
  warnPercent: number;
  criticalPercent: number;
}) {
  const { history, filesystem, warnPercent, criticalPercent } = params;
  const targetKey = [...filesystem.volumes].sort().join(",");
  const points = history
    .map((entry) => {
      const matched = entry.filesystems.find(
        (candidate) => [...candidate.volumes].sort().join(",") === targetKey,
      );
      const t = Date.parse(entry.sampledAt);
      if (!matched || Number.isNaN(t)) return null;
      return {
        t,
        iso: entry.sampledAt,
        usedPct: (matched.usedBytes / matched.capacityBytes) * 100,
        projPct: (matched.projectBytes / matched.capacityBytes) * 100,
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);

  if (points.length < 2) {
    return (
      <div className="border-border bg-muted/40 text-muted-foreground rounded-md border p-4 text-center text-xs">
        采样点不足 2 个（每 15 分钟采样一次），暂无法绘制 24 小时容量趋势曲线。
      </div>
    );
  }

  const W = 900;
  const H = 200;
  const L = 44;
  const R = 14;
  const T = 12;
  const B = 24;
  const t0 = points[0].t;
  const span = Math.max(1, points[points.length - 1].t - t0);
  const xOf = (t: number) => L + ((t - t0) / span) * (W - L - R);
  const yOf = (pct: number) =>
    T + (1 - Math.max(0, Math.min(100, pct)) / 100) * (H - T - B);

  const usedLine = points
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${xOf(p.t).toFixed(1)},${yOf(p.usedPct).toFixed(1)}`,
    )
    .join(" ");
  const usedArea = `${usedLine} L${xOf(points[points.length - 1].t).toFixed(1)},${yOf(0).toFixed(1)} L${xOf(points[0].t).toFixed(1)},${yOf(0).toFixed(1)} Z`;

  const projLine = points
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${xOf(p.t).toFixed(1)},${yOf(p.projPct).toFixed(1)}`,
    )
    .join(" ");

  return (
    <div className="border-border bg-card rounded-lg border p-3">
      <div className="text-muted-foreground mb-2 flex flex-wrap items-center gap-4 text-xs">
        <span className="text-foreground font-medium">
          24 小时容量趋势（{points.length} 个采样点）
        </span>
        <span>蓝面：文件系统总使用率</span>
        <span>深蓝线：Langfuse 数据卷使用率</span>
        <span className="text-amber-600 dark:text-amber-400">
          虚线：预警 {warnPercent}%
        </span>
        <span className="text-destructive">虚线：严重 {criticalPercent}%</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full">
        <line
          x1={L}
          x2={W - R}
          y1={yOf(warnPercent)}
          y2={yOf(warnPercent)}
          strokeDasharray="5 4"
          strokeWidth={1}
          className="stroke-amber-500/70"
        />
        <text
          x={L - 6}
          y={yOf(warnPercent) + 4}
          textAnchor="end"
          className="fill-amber-600 text-[10px] dark:fill-amber-400"
        >
          {warnPercent}%
        </text>
        <line
          x1={L}
          x2={W - R}
          y1={yOf(criticalPercent)}
          y2={yOf(criticalPercent)}
          strokeDasharray="5 4"
          strokeWidth={1}
          className="stroke-destructive/70"
        />
        <text
          x={L - 6}
          y={yOf(criticalPercent) + 4}
          textAnchor="end"
          className="fill-destructive text-[10px]"
        >
          {criticalPercent}%
        </text>
        <line
          x1={L}
          x2={W - R}
          y1={yOf(0)}
          y2={yOf(0)}
          strokeWidth={1}
          className="stroke-border"
        />
        <text
          x={L - 6}
          y={yOf(0) + 4}
          textAnchor="end"
          className="fill-muted-foreground text-[10px]"
        >
          0%
        </text>
        <path d={usedArea} className="fill-blue-500/15" />
        <path
          d={usedLine}
          fill="none"
          strokeWidth={1.8}
          className="stroke-blue-400"
        />
        <path
          d={projLine}
          fill="none"
          strokeWidth={2}
          className="stroke-blue-600 dark:stroke-blue-300"
        />
        <text
          x={L}
          y={H - 6}
          textAnchor="start"
          className="fill-muted-foreground text-[10px]"
        >
          {formatClock(points[0].iso)}
        </text>
        <text
          x={(L + W - R) / 2}
          y={H - 6}
          textAnchor="middle"
          className="fill-muted-foreground text-[10px]"
        >
          {formatClock(points[Math.floor(points.length / 2)].iso)}
        </text>
        <text
          x={W - R}
          y={H - 6}
          textAnchor="end"
          className="fill-muted-foreground text-[10px]"
        >
          {formatClock(points[points.length - 1].iso)}
        </text>
      </svg>
    </div>
  );
}

export function OpsInspectConsole() {
  const basePath = env.NEXT_PUBLIC_BASE_PATH ?? "";
  const apiRoot = `${basePath}/api/ops/inspect`;

  const [tab, setTab] = useState<InspectTab>("overview");
  const [paused, setPaused] = useState(false);
  const [token, setToken] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [showTokenBox, setShowTokenBox] = useState(false);

  const [queueFilter, setQueueFilter] = useState<QueueFilterState>("all");
  const [queueSearch, setQueueSearch] = useState("");
  const [selectedQueueName, setSelectedQueueName] = useState<string | null>(
    null,
  );

  const [overview, setOverview] = useState<OpsOverviewResponse | null>(null);
  const [storage, setStorage] = useState<OpsStorageResponse | null>(null);
  const [queues, setQueues] = useState<QueuesInspectionSnapshot | null>(null);
  const [alerts, setAlerts] = useState<OpsAlertsResponse | null>(null);

  const [lastUpdatedText, setLastUpdatedText] = useState("加载中…");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [isFetching, setIsFetching] = useState(false);

  const failureCountRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const hash = window.location.hash.replace(/^#/, "");
      const tokenMatch = hash.match(/(?:^|&)token=([^&]+)/);
      if (tokenMatch?.[1]) {
        const decoded = decodeURIComponent(tokenMatch[1]);
        window.sessionStorage.setItem(TOKEN_STORAGE_KEY, decoded);
        setToken(decoded);
        setTokenDraft(decoded);
      } else {
        const saved = window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
        if (saved) {
          setToken(saved);
          setTokenDraft(saved);
        }
      }
      const tabPart = hash.split("&")[0]?.split("/")[0] ?? "";
      if (isInspectTab(tabPart)) {
        setTab(tabPart);
        window.history.replaceState(null, "", `#${tabPart}`);
      } else if (tokenMatch) {
        window.history.replaceState(null, "", "#overview");
      }
    } catch {
      // Ignore storage access errors in restricted browsers.
    }
  }, []);

  const refreshIntervalMs =
    tab === "storage" || tab === "alerts" ? 15000 : 5000;

  const fetchSection = useCallback(async () => {
    if (typeof document !== "undefined" && document.hidden) return;

    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setIsFetching(true);

    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 12000);

    let shouldScheduleNext = !paused;
    let nextDelayMs = refreshIntervalMs;

    try {
      let path = `${apiRoot}/${tab}`;
      if (tab === "queues") {
        const params = new URLSearchParams({
          state: queueFilter,
          q: queueSearch,
        });
        path = `${path}?${params.toString()}`;
      }

      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (token) {
        headers["X-Inspect-Token"] = token;
      }

      const response = await fetch(path, {
        method: "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = `请求失败 (HTTP ${response.status})`;
        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const body = (await response.json().catch(() => null)) as {
            detail?: string;
          } | null;
          if (body?.detail) detail = body.detail;
        }
        if (response.status === 401 || response.status === 403) {
          setAuthRequired(response.status === 401);
          setErrorBanner(detail);
          shouldScheduleNext = false;
          return;
        }
        throw new Error(detail);
      }

      const payload: unknown = await response.json();
      controller.signal.throwIfAborted();

      if (tab === "overview") {
        setOverview(payload as OpsOverviewResponse);
      } else if (tab === "storage") {
        setStorage(payload as OpsStorageResponse);
      } else if (tab === "queues") {
        const qData = payload as QueuesInspectionSnapshot;
        setQueues(qData);
        setSelectedQueueName((prev) => {
          if (prev && qData.queues.some((q) => q.queueName === prev)) {
            return prev;
          }
          return qData.queues.find((q) => q.failed > 0)?.queueName ?? null;
        });
      } else {
        setAlerts(payload as OpsAlertsResponse);
      }

      failureCountRef.current = 0;
      setAuthRequired(false);
      setErrorBanner(null);
      setLastUpdatedText(
        `更新于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`,
      );
    } catch (err) {
      if (!controller.signal.aborted || timedOut) {
        failureCountRef.current += 1;
        const backoffSeconds = Math.min(failureCountRef.current, 3) * 10;
        nextDelayMs = backoffSeconds * 1000;
        let msg = "无法连接 Inspect 接口。";
        if (timedOut) {
          msg = "读取超时。";
        } else if (err instanceof Error) {
          msg = err.message;
        }
        setErrorBanner(
          `读取失败：${msg} ${paused ? "" : `${backoffSeconds} 秒后自动重试。`}`.trim(),
        );
      } else {
        shouldScheduleNext = false;
      }
    } finally {
      clearTimeout(deadline);
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
        setIsFetching(false);
      }
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      if (shouldScheduleNext && !paused) {
        timerRef.current = setTimeout(() => {
          fetchSection().catch(() => undefined);
        }, nextDelayMs);
      }
    }
  }, [
    apiRoot,
    paused,
    queueFilter,
    queueSearch,
    refreshIntervalMs,
    tab,
    token,
  ]);

  useEffect(() => {
    if (paused) {
      if (timerRef.current) clearTimeout(timerRef.current);
      activeAbortRef.current?.abort();
      return;
    }
    fetchSection().catch(() => undefined);
    const onVisibility = () => {
      if (!document.hidden && !paused) {
        fetchSection().catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (timerRef.current) clearTimeout(timerRef.current);
      activeAbortRef.current?.abort();
    };
  }, [fetchSection, paused]);

  const selectTab = (nextTab: InspectTab) => {
    setTab(nextTab);
    if (typeof window !== "undefined") {
      try {
        window.history.replaceState(null, "", `#${nextTab}`);
      } catch {
        // Ignore history state errors
      }
    }
  };

  const applyToken = () => {
    const trimmed = tokenDraft.trim();
    setToken(trimmed);
    setShowTokenBox(false);
    if (typeof window !== "undefined") {
      try {
        if (trimmed) {
          window.sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
        } else {
          window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
        }
      } catch {
        // Ignore sessionStorage errors
      }
    }
  };

  const overallIndicatorClass = getOverallIndicatorClass({
    errorBanner,
    paused,
    overviewStatus: overview?.overallStatus,
    storageStatus: storage?.overallStatus,
  });

  const renderFindingsList = (findings: OpsFinding[]) => {
    if (findings.length === 0) {
      return (
        <div className="mb-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-300">
          当前未发现存储预警、连接池瓶颈或异步队列异常积压。
        </div>
      );
    }

    return (
      <div className="mb-4 space-y-2">
        {findings.map((finding) => {
          let findingToneClass = "border-border bg-muted/50";
          if (finding.severity === "critical") {
            findingToneClass = "border-destructive/40 bg-destructive/10";
          } else if (finding.severity === "warn") {
            findingToneClass = "border-amber-500/40 bg-amber-500/10";
          }
          return (
            <div
              key={`${finding.code}-${finding.title}`}
              className={`rounded-lg border px-4 py-3 text-sm ${findingToneClass}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${statusBadgeClass(finding.severity)}`}
                >
                  {statusLabel(finding.severity)}
                </span>
                <span className="text-foreground font-bold">
                  {finding.title}
                </span>
                <span className="text-muted-foreground text-xs">
                  [{finding.category}]
                </span>
              </div>
              <div className="text-foreground/90 mt-1 text-xs">
                {finding.detail}
              </div>
              <div className="text-muted-foreground mt-1 text-xs">
                下一步：{finding.nextStep}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const selectedQueue: BullMqQueueSummary | null =
    queues?.queues.find((q) => q.queueName === selectedQueueName) ?? null;

  return (
    <div className="bg-background text-foreground min-h-screen text-sm">
      <header className="border-border bg-card sticky top-0 z-10 flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="text-base font-bold">Langfuse Inspect</h1>
          <span className="bg-muted text-muted-foreground rounded-full px-2.5 py-0.5 text-xs">
            {overview?.cluster
              ? `v${overview.cluster.version} · ${overview.cluster.writeMode}`
              : "只读运维诊断"}
          </span>
          <Link
            href="/"
            className="text-xs text-blue-600 hover:underline dark:text-blue-400"
          >
            返回控制台
          </Link>
        </div>

        <div className="text-muted-foreground ml-auto flex flex-wrap items-center gap-2 text-xs">
          <span
            className={`inline-block h-2 w-2 rounded-full ${overallIndicatorClass}`}
          />
          <span>{lastUpdatedText}</span>
          <span>· 每 {refreshIntervalMs / 1000} 秒刷新</span>
          <button
            type="button"
            disabled={paused || isFetching}
            onClick={() => {
              fetchSection().catch(() => undefined);
            }}
            className="border-border bg-background text-foreground hover:bg-muted rounded-md border px-2.5 py-1 text-xs disabled:opacity-50"
          >
            {isFetching ? "读取中…" : "刷新"}
          </button>
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className={`rounded-md border px-2.5 py-1 text-xs ${
              paused
                ? "border-blue-600 bg-blue-600 text-white"
                : "border-border bg-background text-foreground hover:bg-muted"
            }`}
          >
            {paused ? "继续" : "暂停"}
          </button>
          <button
            type="button"
            onClick={() => setShowTokenBox((v) => !v)}
            className="border-border bg-background text-foreground hover:bg-muted rounded-md border px-2.5 py-1 text-xs"
          >
            {token ? "已设口令" : "口令"}
          </button>
        </div>
      </header>

      {showTokenBox || authRequired ? (
        <div className="mx-auto mt-3 max-w-7xl px-4">
          <div className="border-border bg-card flex flex-wrap items-center gap-2 rounded-lg border p-3 text-xs">
            <span className="text-muted-foreground">
              X-Inspect-Token 口令（仅保存在当前标签页 sessionStorage）：
            </span>
            <input
              type="password"
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              placeholder="输入服务端 LANGFUSE_INSPECT_TOKEN"
              className="border-border bg-background text-foreground min-w-64 rounded-md border px-2.5 py-1 text-xs"
            />
            <button
              type="button"
              onClick={applyToken}
              className="rounded-md bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700"
            >
              保存并重试
            </button>
            <Link
              href="/auth/sign-in?targetPath=/inspect"
              className="ml-2 text-blue-600 hover:underline dark:text-blue-400"
            >
              或使用运维项目成员账号登录 →
            </Link>
          </div>
        </div>
      ) : null}

      {errorBanner ? (
        <div role="status" className="mx-auto mt-3 max-w-7xl px-4">
          <div className="border-destructive bg-destructive/10 text-destructive rounded-md border-l-4 px-3.5 py-2 text-xs">
            {errorBanner}
          </div>
        </div>
      ) : null}

      <nav className="mx-auto flex max-w-7xl gap-1 px-4 pt-3">
        {(
          [
            ["overview", "系统诊断"],
            ["storage", "存储与容量"],
            ["queues", "队列与迁移"],
            ["alerts", "项目告警"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => selectTab(key)}
            className={`border-border rounded-t-lg border border-b-0 px-4 py-2 text-sm ${
              tab === key
                ? "bg-card text-foreground font-bold"
                : "bg-muted/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </nav>

      <main className="mx-auto max-w-7xl px-4 pb-12">
        <div className="border-border bg-card rounded-tr-lg rounded-b-lg border p-4">
          {tab === "overview" &&
            (!overview ? (
              <div className="text-muted-foreground py-12 text-center">
                正在读取系统诊断快照…
              </div>
            ) : (
              <div>
                {renderFindingsList(overview.findings)}

                <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground flex items-center justify-between text-xs">
                      <span>Postgres 数据库</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 ${statusBadgeClass(overview.cluster.postgres.status)}`}
                      >
                        {statusLabel(overview.cluster.postgres.status)}
                      </span>
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {overview.cluster.postgres.status === "ok"
                        ? `${overview.cluster.postgres.totalConnections} / ${overview.cluster.postgres.maxConnections} 连接`
                        : "连接异常"}
                    </div>
                    <div className="text-muted-foreground mt-1 text-xs">
                      {overview.cluster.postgres.status === "ok"
                        ? `探活 ${overview.cluster.postgres.latencyMs}ms · 占用 ${overview.cluster.postgres.connectionPercent}% · 活跃查询 ${overview.cluster.postgres.activeQueries} · 库体积 ${overview.databaseStorage.postgres.status === "ok" ? formatBytes(overview.databaseStorage.postgres.databaseBytes) : "—"}`
                        : overview.cluster.postgres.error}
                    </div>
                  </div>

                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground flex items-center justify-between text-xs">
                      <span>ClickHouse 分析库</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 ${statusBadgeClass(overview.cluster.clickhouse.status)}`}
                      >
                        {statusLabel(overview.cluster.clickhouse.status)}
                      </span>
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {overview.cluster.clickhouse.status === "ok"
                        ? `${overview.cluster.clickhouse.eventsLast1h.toLocaleString()} 条 / 1h`
                        : "查询异常"}
                    </div>
                    <div className="text-muted-foreground mt-1 text-xs">
                      {overview.cluster.clickhouse.status === "ok"
                        ? `探活 ${overview.cluster.clickhouse.latencyMs}ms · v${overview.cluster.clickhouse.version} · 近3m写入 ${overview.cluster.clickhouse.hasEventsLast3m ? "有" : "无"} · 未完成Mutation ${overview.cluster.clickhouse.unfinishedMutations}`
                        : overview.cluster.clickhouse.error}
                    </div>
                  </div>

                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground flex items-center justify-between text-xs">
                      <span>Redis 缓存与调度</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 ${statusBadgeClass(overview.cluster.redis.status)}`}
                      >
                        {statusLabel(overview.cluster.redis.status)}
                      </span>
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {overview.cluster.redis.status === "ok"
                        ? formatBytes(overview.cluster.redis.usedMemoryBytes)
                        : "不可用"}
                    </div>
                    <div className="text-muted-foreground mt-1 text-xs">
                      {overview.cluster.redis.status === "ok"
                        ? `探活 ${overview.cluster.redis.latencyMs}ms · 客户端 ${overview.cluster.redis.connectedClients}${overview.cluster.redis.memoryPercent !== null ? ` · 内存上限 ${overview.cluster.redis.memoryPercent}%` : ""} · 驱逐键 ${overview.cluster.redis.evictedKeys}`
                        : (overview.cluster.redis.error ?? "未连接")}
                    </div>
                  </div>

                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground flex items-center justify-between text-xs">
                      <span>宿主机与数据库存储</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 ${statusBadgeClass(
                          overview.hostStorage.status === "unavailable"
                            ? "info"
                            : overview.hostStorage.severity,
                        )}`}
                      >
                        {overview.hostStorage.status === "unavailable"
                          ? "数据库探针"
                          : statusLabel(overview.hostStorage.severity)}
                      </span>
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {(() => {
                        if (overview.hostStorage.status !== "unavailable") {
                          return `盘 ${overview.hostStorage.filesystems[0]?.usedPercent.toFixed(1) ?? 0}% · 卷 ${overview.hostStorage.filesystems[0]?.projectPercent.toFixed(1) ?? 0}%`;
                        }
                        if (
                          overview.databaseStorage.clickhouse.status === "ok" &&
                          overview.databaseStorage.clickhouse.disks[0]
                        ) {
                          return `CH 盘 ${overview.databaseStorage.clickhouse.disks[0].usedPercent.toFixed(1)}%`;
                        }
                        return "—";
                      })()}
                    </div>
                    <div className="text-muted-foreground mt-1 text-xs">
                      {overview.hostStorage.status !== "unavailable"
                        ? `采样于 ${formatAgo(overview.hostStorage.sampledAt)} · 阈值 ${overview.hostStorage.warnPercent}% / ${overview.hostStorage.criticalPercent}%`
                        : "未挂载宿主机 status.json，已读取数据库实时磁盘容量"}
                    </div>
                  </div>

                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground flex items-center justify-between text-xs">
                      <span>BullMQ 异步队列</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 ${statusBadgeClass(
                          overview.queuesSummary.failed > 0 ||
                            overview.queuesSummary.retrying > 0
                            ? "warn"
                            : "ok",
                        )}`}
                      >
                        {(() => {
                          if (overview.queuesSummary.failed > 0) {
                            return `${overview.queuesSummary.failed} 失败`;
                          }
                          if (overview.queuesSummary.retrying > 0) {
                            return `${overview.queuesSummary.retrying} 重试中`;
                          }
                          return "无失败";
                        })()}
                      </span>
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {overview.queuesSummary.active} 运行 ·{" "}
                      {overview.queuesSummary.waiting} 排队
                    </div>
                    <div className="text-muted-foreground mt-1 text-xs">
                      延迟重试 {overview.queuesSummary.retrying} · 定时待触发{" "}
                      {overview.queuesSummary.scheduled} · 最老等待{" "}
                      {formatDuration(
                        overview.queuesSummary.maxWaitingAgeSeconds,
                      )}
                    </div>
                  </div>

                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground flex items-center justify-between text-xs">
                      <span>v4 事件同步 & 后台迁移</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 ${statusBadgeClass(
                          overview.cluster.eventPropagation.stuck ||
                            overview.cluster.backgroundMigrations.status ===
                              "failed"
                            ? "critical"
                            : "ok",
                        )}`}
                      >
                        {overview.cluster.eventPropagation.stuck
                          ? "同步停滞"
                          : statusLabel(
                              overview.cluster.backgroundMigrations.status,
                            )}
                      </span>
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {(() => {
                        if (!overview.cluster.eventPropagation.enabled) {
                          return "Legacy 模式";
                        }
                        if (
                          overview.cluster.eventPropagation
                            .secondsSinceLastRun !== null
                        ) {
                          return `${formatDuration(overview.cluster.eventPropagation.secondsSinceLastRun)} 前运行`;
                        }
                        return "等待首次调度";
                      })()}
                    </div>
                    <div className="text-muted-foreground mt-1 text-xs">
                      Web 运行 {formatDuration(overview.cluster.uptimeSeconds)}{" "}
                      · RSS {formatBytes(overview.cluster.webMemoryRssBytes)}
                    </div>
                  </div>
                </div>

                <h2 className="mb-2 text-sm font-bold">
                  Postgres 在线进程与连接池分布（pg_stat_activity）
                </h2>
                <div className="border-border overflow-x-auto rounded-lg border">
                  <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-border bg-muted/60 text-muted-foreground border-b">
                        <th className="px-3 py-2 font-medium">
                          进程 / application_name
                        </th>
                        <th className="px-3 py-2 font-medium">客户端 IP</th>
                        <th className="px-3 py-2 text-right font-medium">
                          连接数
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          活跃查询
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          Idle in Tx
                        </th>
                        <th className="px-3 py-2 font-medium">最早连接</th>
                        <th className="px-3 py-2 font-medium">最近活动</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.cluster.postgres.status !== "ok" ||
                      overview.cluster.postgres.processes.length === 0 ? (
                        <tr>
                          <td
                            colSpan={7}
                            className="text-muted-foreground px-3 py-6 text-center"
                          >
                            暂无数据库进程活动数据
                          </td>
                        </tr>
                      ) : (
                        overview.cluster.postgres.processes.map((proc, idx) => (
                          <tr
                            key={`${proc.applicationName}-${proc.clientAddr ?? "local"}-${idx}`}
                            className="border-border hover:bg-muted/30 border-b last:border-b-0"
                          >
                            <td className="px-3 py-2 font-medium">
                              {proc.applicationName}
                            </td>
                            <td className="text-muted-foreground px-3 py-2 font-mono">
                              {proc.clientAddr ?? "local"}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {proc.connections}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {proc.activeQueries}
                            </td>
                            <td
                              className={`px-3 py-2 text-right tabular-nums ${
                                proc.idleInTransaction > 0
                                  ? "font-bold text-amber-600 dark:text-amber-400"
                                  : ""
                              }`}
                            >
                              {proc.idleInTransaction}
                            </td>
                            <td className="text-muted-foreground px-3 py-2">
                              {formatClock(proc.startedAt)}
                            </td>
                            <td className="text-muted-foreground px-3 py-2">
                              {formatAgo(proc.lastActiveAt)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}

          {tab === "storage" &&
            (!storage ? (
              <div className="text-muted-foreground py-12 text-center">
                正在读取存储与数据库容量明细…
              </div>
            ) : (
              <div className="space-y-6">
                {renderFindingsList(storage.findings)}

                {(() => {
                  const hostStorage = storage.hostStorage;
                  if (hostStorage.status === "unavailable") return null;
                  return (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-sm font-bold">
                          宿主机文件系统与 Docker 数据卷监控
                        </h2>
                        <span className="text-muted-foreground text-xs">
                          最近采样：{formatClock(hostStorage.sampledAt)}（
                          {formatAgo(hostStorage.sampledAt)}）· 预警阈值{" "}
                          {hostStorage.warnPercent}% / 严重阈值{" "}
                          {hostStorage.criticalPercent}%
                        </span>
                      </div>

                      {hostStorage.filesystems.map((fs, idx) => (
                        <div
                          key={fs.volumes.join(",")}
                          className="border-border bg-muted/20 space-y-4 rounded-lg border p-4"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-bold">
                              文件系统 #{idx + 1}（挂载 {fs.volumes.length}{" "}
                              个数据卷）
                            </div>
                            <span
                              className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusBadgeClass(
                                hostStorage.status === "stale"
                                  ? "stale"
                                  : fs.severity,
                              )}`}
                            >
                              {hostStorage.status === "stale"
                                ? "快照已过期"
                                : statusLabel(fs.severity)}
                            </span>
                          </div>

                          <div
                            className={`grid grid-cols-1 gap-4 ${
                              fs.inodesUsedPercent !== null &&
                              fs.inodesUsed !== null &&
                              fs.inodesTotal !== null
                                ? "md:grid-cols-3"
                                : "md:grid-cols-2"
                            }`}
                          >
                            <div className="bg-card rounded-md p-3">
                              <div className="mb-1 flex justify-between text-xs">
                                <span className="text-muted-foreground">
                                  文件系统总占用（含同盘其他服务）
                                </span>
                                <span className="font-bold tabular-nums">
                                  {formatBytes(fs.usedBytes)} /{" "}
                                  {formatBytes(fs.capacityBytes)}（
                                  {fs.usedPercent.toFixed(1)}%）
                                </span>
                              </div>
                              {renderCapacityBarSvg({
                                percent: fs.usedPercent,
                                warnPercent: hostStorage.warnPercent,
                                criticalPercent: hostStorage.criticalPercent,
                                severity: fs.severity,
                              })}
                            </div>

                            <div className="bg-card rounded-md p-3">
                              <div className="mb-1 flex justify-between text-xs">
                                <span className="text-muted-foreground">
                                  Langfuse Docker 数据卷合计
                                </span>
                                <span className="font-bold tabular-nums">
                                  {formatBytes(fs.projectBytes)} /{" "}
                                  {formatBytes(fs.capacityBytes)}（
                                  {fs.projectPercent.toFixed(1)}%）
                                </span>
                              </div>
                              {renderCapacityBarSvg({
                                percent: fs.projectPercent,
                                warnPercent: hostStorage.warnPercent,
                                criticalPercent: hostStorage.criticalPercent,
                                severity: fs.severity,
                              })}
                            </div>

                            {fs.inodesUsedPercent !== null &&
                            fs.inodesUsed !== null &&
                            fs.inodesTotal !== null ? (
                              <div className="bg-card rounded-md p-3">
                                <div className="mb-1 flex justify-between text-xs">
                                  <span className="text-muted-foreground">
                                    文件系统 Inode 占用
                                  </span>
                                  <span className="font-bold tabular-nums">
                                    {fs.inodesUsed.toLocaleString()} /{" "}
                                    {fs.inodesTotal.toLocaleString()}（
                                    {fs.inodesUsedPercent.toFixed(1)}%）
                                  </span>
                                </div>
                                {renderCapacityBarSvg({
                                  percent: fs.inodesUsedPercent,
                                  warnPercent: hostStorage.warnPercent,
                                  criticalPercent: hostStorage.criticalPercent,
                                  severity: fs.severity,
                                })}
                              </div>
                            ) : null}
                          </div>

                          {fs.growth ? (
                            <div className="text-muted-foreground flex flex-wrap gap-4 text-xs">
                              <span>
                                观察窗口：
                                {formatDuration(fs.growth.windowSeconds)}
                              </span>
                              <span>
                                磁盘净增速：
                                <b className="text-foreground">
                                  {fs.growth.usedGrowthBytesPerHour >= 0
                                    ? `+${formatBytes(fs.growth.usedGrowthBytesPerHour)}/h`
                                    : `-${formatBytes(Math.abs(fs.growth.usedGrowthBytesPerHour))}/h`}
                                </b>
                              </span>
                              <span>
                                数据卷净增速：
                                <b className="text-foreground">
                                  {fs.growth.projectGrowthBytesPerHour >= 0
                                    ? `+${formatBytes(fs.growth.projectGrowthBytesPerHour)}/h`
                                    : `-${formatBytes(Math.abs(fs.growth.projectGrowthBytesPerHour))}/h`}
                                </b>
                              </span>
                              <span>
                                预计触达严重线：
                                <b className="text-foreground">
                                  {fs.growth.estimatedDaysToCritical !== null
                                    ? `${fs.growth.estimatedDaysToCritical} 天`
                                    : "当前增速稳定"}
                                </b>
                              </span>
                              <span>
                                预计满盘：
                                <b className="text-foreground">
                                  {fs.growth.estimatedDaysToFull !== null
                                    ? `${fs.growth.estimatedDaysToFull} 天`
                                    : "当前增速稳定"}
                                </b>
                              </span>
                            </div>
                          ) : null}

                          {renderStorageTrendSvg({
                            history: hostStorage.history,
                            filesystem: fs,
                            warnPercent: hostStorage.warnPercent,
                            criticalPercent: hostStorage.criticalPercent,
                          })}

                          {fs.volumeBreakdown.length > 0 ? (
                            <div className="border-border bg-card overflow-x-auto rounded-lg border">
                              <table className="w-full min-w-[560px] border-collapse text-left text-xs">
                                <thead>
                                  <tr className="border-border bg-muted/60 text-muted-foreground border-b">
                                    <th className="px-3 py-2 font-medium">
                                      Docker 数据卷
                                    </th>
                                    <th className="px-3 py-2 text-right font-medium">
                                      已分配容量
                                    </th>
                                    <th className="px-3 py-2 text-right font-medium">
                                      占 Langfuse 卷比例
                                    </th>
                                    <th className="px-3 py-2 text-right font-medium">
                                      占整盘比例
                                    </th>
                                    <th className="w-44 px-3 py-2 font-medium">
                                      分布
                                    </th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {fs.volumeBreakdown.map((vol) => (
                                    <tr
                                      key={vol.volume}
                                      className="border-border border-b last:border-b-0"
                                    >
                                      <td className="px-3 py-2 font-mono font-medium">
                                        {vol.volume}
                                      </td>
                                      <td className="px-3 py-2 text-right tabular-nums">
                                        {formatBytes(vol.bytes)}
                                      </td>
                                      <td className="px-3 py-2 text-right tabular-nums">
                                        {vol.percentOfProject.toFixed(1)}%
                                      </td>
                                      <td className="px-3 py-2 text-right tabular-nums">
                                        {vol.percentOfCapacity.toFixed(2)}%
                                      </td>
                                      <td className="px-3 py-2">
                                        {renderCapacityBarSvg({
                                          percent: vol.percentOfProject,
                                        })}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  );
                })()}

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <h2 className="text-sm font-bold">
                        ClickHouse 磁盘与 Top 表占用（system.parts）
                      </h2>
                      {storage.databaseStorage.clickhouse.status === "ok" &&
                      storage.databaseStorage.clickhouse.disks[0] ? (
                        <span className="text-muted-foreground text-xs">
                          磁盘剩余{" "}
                          {formatBytes(
                            storage.databaseStorage.clickhouse.disks[0]
                              .freeBytes,
                          )}{" "}
                          /{" "}
                          {formatBytes(
                            storage.databaseStorage.clickhouse.disks[0]
                              .totalBytes,
                          )}
                        </span>
                      ) : null}
                    </div>
                    <div className="border-border overflow-x-auto rounded-lg border">
                      <table className="w-full min-w-[480px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-border bg-muted/60 text-muted-foreground border-b">
                            <th className="px-3 py-2 font-medium">表名</th>
                            <th className="px-3 py-2 text-right font-medium">
                              行数
                            </th>
                            <th className="px-3 py-2 text-right font-medium">
                              压缩落盘
                            </th>
                            <th className="px-3 py-2 text-right font-medium">
                              未压缩
                            </th>
                            <th className="px-3 py-2 text-right font-medium">
                              Parts
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {(() => {
                            if (
                              storage.databaseStorage.clickhouse.status ===
                              "error"
                            ) {
                              return (
                                <tr>
                                  <td
                                    colSpan={5}
                                    className="text-destructive px-3 py-6 text-center"
                                  >
                                    {storage.databaseStorage.clickhouse.error}
                                  </td>
                                </tr>
                              );
                            }
                            if (
                              storage.databaseStorage.clickhouse.tables
                                .length === 0
                            ) {
                              return (
                                <tr>
                                  <td
                                    colSpan={5}
                                    className="text-muted-foreground px-3 py-6 text-center"
                                  >
                                    暂无 ClickHouse 活跃分区数据
                                  </td>
                                </tr>
                              );
                            }
                            return storage.databaseStorage.clickhouse.tables.map(
                              (tbl) => (
                                <tr
                                  key={tbl.table}
                                  className="border-border hover:bg-muted/30 border-b last:border-b-0"
                                >
                                  <td className="px-3 py-2 font-mono font-medium">
                                    {tbl.table}
                                  </td>
                                  <td className="px-3 py-2 text-right tabular-nums">
                                    {tbl.rows.toLocaleString()}
                                  </td>
                                  <td className="px-3 py-2 text-right font-medium tabular-nums">
                                    {formatBytes(tbl.compressedBytes)}
                                  </td>
                                  <td className="text-muted-foreground px-3 py-2 text-right tabular-nums">
                                    {formatBytes(tbl.uncompressedBytes)}
                                    {tbl.compressionRatio
                                      ? ` (${tbl.compressionRatio}x)`
                                      : ""}
                                  </td>
                                  <td className="text-muted-foreground px-3 py-2 text-right tabular-nums">
                                    {tbl.activeParts}
                                  </td>
                                </tr>
                              ),
                            );
                          })()}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <h2 className="text-sm font-bold">
                        Postgres 库与 Top 表占用（pg_stat_user_tables）
                      </h2>
                      {storage.databaseStorage.postgres.status === "ok" ? (
                        <span className="text-muted-foreground text-xs">
                          库总计{" "}
                          {formatBytes(
                            storage.databaseStorage.postgres.databaseBytes,
                          )}
                        </span>
                      ) : null}
                    </div>
                    <div className="border-border overflow-x-auto rounded-lg border">
                      <table className="w-full min-w-[480px] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-border bg-muted/60 text-muted-foreground border-b">
                            <th className="px-3 py-2 font-medium">表名</th>
                            <th className="px-3 py-2 text-right font-medium">
                              估算行数
                            </th>
                            <th className="px-3 py-2 text-right font-medium">
                              总大小
                            </th>
                            <th className="px-3 py-2 text-right font-medium">
                              表数据
                            </th>
                            <th className="px-3 py-2 text-right font-medium">
                              索引
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {(() => {
                            if (
                              storage.databaseStorage.postgres.status ===
                              "error"
                            ) {
                              return (
                                <tr>
                                  <td
                                    colSpan={5}
                                    className="text-destructive px-3 py-6 text-center"
                                  >
                                    {storage.databaseStorage.postgres.error}
                                  </td>
                                </tr>
                              );
                            }
                            if (
                              storage.databaseStorage.postgres.tables.length ===
                              0
                            ) {
                              return (
                                <tr>
                                  <td
                                    colSpan={5}
                                    className="text-muted-foreground px-3 py-6 text-center"
                                  >
                                    暂无 Postgres 用户表数据
                                  </td>
                                </tr>
                              );
                            }
                            return storage.databaseStorage.postgres.tables.map(
                              (tbl) => (
                                <tr
                                  key={tbl.table}
                                  className="border-border hover:bg-muted/30 border-b last:border-b-0"
                                >
                                  <td className="px-3 py-2 font-mono font-medium">
                                    {tbl.table}
                                  </td>
                                  <td className="px-3 py-2 text-right tabular-nums">
                                    {tbl.estimatedRows.toLocaleString()}
                                  </td>
                                  <td className="px-3 py-2 text-right font-medium tabular-nums">
                                    {formatBytes(tbl.totalBytes)}
                                  </td>
                                  <td className="text-muted-foreground px-3 py-2 text-right tabular-nums">
                                    {formatBytes(tbl.tableBytes)}
                                  </td>
                                  <td className="text-muted-foreground px-3 py-2 text-right tabular-nums">
                                    {formatBytes(tbl.indexBytes)}
                                  </td>
                                </tr>
                              ),
                            );
                          })()}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>
            ))}

          {tab === "queues" &&
            (!queues ? (
              <div className="text-muted-foreground py-12 text-center">
                正在读取 BullMQ 异步队列快照…
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground text-xs">执行中</div>
                    <div className="mt-1 text-xl font-bold text-blue-600 tabular-nums dark:text-blue-400">
                      {queues.totals.active}
                    </div>
                  </div>
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground text-xs">
                      排队待处理
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {queues.totals.waiting}
                    </div>
                  </div>
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground text-xs">
                      定时待触发 (Cron)
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {queues.totals.scheduled}
                    </div>
                    {Math.max(
                      0,
                      queues.totals.delayed -
                        queues.totals.scheduled -
                        queues.totals.retrying,
                    ) > 0 ? (
                      <div className="text-muted-foreground mt-0.5 text-[11px] tabular-nums">
                        +
                        {Math.max(
                          0,
                          queues.totals.delayed -
                            queues.totals.scheduled -
                            queues.totals.retrying,
                        )}{" "}
                        防抖延迟
                      </div>
                    ) : null}
                  </div>
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground text-xs">
                      延迟重试
                    </div>
                    <div
                      className={`mt-1 text-xl font-bold tabular-nums ${
                        queues.totals.retrying > 0
                          ? "text-amber-600 dark:text-amber-400"
                          : ""
                      }`}
                    >
                      {queues.totals.retrying}
                    </div>
                  </div>
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground text-xs">
                      失败任务 (DLQ)
                    </div>
                    <div
                      className={`mt-1 text-xl font-bold tabular-nums ${
                        queues.totals.failed > 0 ? "text-destructive" : ""
                      }`}
                    >
                      {queues.totals.failed}
                    </div>
                  </div>
                  <div className="bg-muted/50 rounded-lg p-3">
                    <div className="text-muted-foreground text-xs">
                      最老等待时长
                    </div>
                    <div className="mt-1 text-xl font-bold tabular-nums">
                      {formatDuration(queues.totals.maxWaitingAgeSeconds)}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      ["all", "全部队列"],
                      ["active", "有活动或积压"],
                      ["problem", "预警 / 有失败"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setQueueFilter(key)}
                      className={`rounded-md border px-3 py-1 text-xs ${
                        queueFilter === key
                          ? "border-blue-600 bg-blue-600 font-medium text-white"
                          : "border-border bg-background text-foreground hover:bg-muted"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                  <input
                    type="text"
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    placeholder="搜索队列名称或分类 (ingestion / evaluation…)"
                    className="border-border bg-background text-foreground min-w-64 rounded-md border px-3 py-1 text-xs"
                  />
                </div>

                <div className="border-border overflow-x-auto rounded-lg border">
                  <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-border bg-muted/60 text-muted-foreground border-b">
                        <th className="px-3 py-2 font-medium">逻辑队列名</th>
                        <th className="px-3 py-2 font-medium">分类</th>
                        <th className="px-3 py-2 text-right font-medium">
                          分片数
                        </th>
                        <th className="px-3 py-2 font-medium">状态</th>
                        <th className="px-3 py-2 text-right font-medium">
                          执行中
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          排队
                        </th>
                        <th
                          className="px-3 py-2 text-right font-medium"
                          title="BullMQ Cron 周期调度器预置的下一次待触发占位任务数（及首次防抖延迟任务数）"
                        >
                          定时待触发
                        </th>
                        <th
                          className="px-3 py-2 text-right font-medium"
                          title="任务执行失败后处于 backoff 退避等待重试中的任务数（attemptsMade > 0）"
                        >
                          延迟重试
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          失败
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          最老等待
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {queues.queues.length === 0 ? (
                        <tr>
                          <td
                            colSpan={10}
                            className="text-muted-foreground px-3 py-6 text-center"
                          >
                            当前筛选条件下无匹配队列
                          </td>
                        </tr>
                      ) : (
                        queues.queues.map((q) => {
                          const initialDelayed = Math.max(
                            0,
                            q.delayed - q.scheduled - q.retrying,
                          );
                          return (
                            <tr
                              key={q.queueName}
                              onClick={() => setSelectedQueueName(q.queueName)}
                              className={`border-border hover:bg-muted/40 cursor-pointer border-b last:border-b-0 ${
                                selectedQueueName === q.queueName
                                  ? "bg-muted/50"
                                  : ""
                              }`}
                            >
                              <td className="px-3 py-2 font-mono font-medium">
                                {q.queueName}
                              </td>
                              <td className="text-muted-foreground px-3 py-2">
                                {q.category}
                              </td>
                              <td className="text-muted-foreground px-3 py-2 text-right tabular-nums">
                                {q.shards}
                              </td>
                              <td className="px-3 py-2">
                                <span
                                  className={`inline-block rounded-full border px-2 py-0.5 text-xs ${statusBadgeClass(q.status)}`}
                                >
                                  {statusLabel(q.status)}
                                </span>
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {q.active}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {q.waiting}
                              </td>
                              <td
                                className={`px-3 py-2 text-right tabular-nums ${
                                  initialDelayed > 0
                                    ? ""
                                    : "text-muted-foreground"
                                }`}
                              >
                                {initialDelayed > 0
                                  ? `${q.scheduled} (+${initialDelayed} 延迟)`
                                  : q.scheduled}
                              </td>
                              <td
                                className={`px-3 py-2 text-right tabular-nums ${
                                  q.retrying > 0
                                    ? "font-bold text-amber-600 dark:text-amber-400"
                                    : ""
                                }`}
                              >
                                {q.retrying}
                              </td>
                              <td
                                className={`px-3 py-2 text-right tabular-nums ${
                                  q.failed > 0
                                    ? "text-destructive font-bold"
                                    : ""
                                }`}
                              >
                                {q.failed}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {formatDuration(q.oldestWaitingAgeSeconds)}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {selectedQueue && selectedQueue.recentFailures.length > 0 ? (
                  <div>
                    <h2 className="mb-2 text-sm font-bold">
                      最近失败任务报错：{selectedQueue.queueName}
                      （仅展示脱敏元数据，不读取业务载荷）
                    </h2>
                    <div className="space-y-2">
                      {selectedQueue.recentFailures.map((item) => (
                        <div
                          key={`${item.shardName}-${item.jobId}`}
                          className="border-destructive bg-muted/50 rounded-md border-l-4 p-3 font-mono text-xs"
                        >
                          <div className="text-muted-foreground mb-1">
                            分片={item.shardName} · jobId={item.jobId} · 名称=
                            {item.jobName} · 尝试={item.attemptsMade} 次 ·
                            失败于 {formatClock(item.finishedAt)}
                          </div>
                          <div className="text-destructive break-all whitespace-pre-wrap">
                            {item.failedReason}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ))}

          {tab === "alerts" &&
            (!alerts ? (
              <div className="text-muted-foreground py-12 text-center">
                正在读取项目告警配置…
              </div>
            ) : (
              <div>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-bold">
                    运维项目业务监控告警（Project ID:{" "}
                    {alerts.projectId ?? "未配置"}）
                  </h2>
                  <span className="text-muted-foreground text-xs">
                    共 {alerts.alerts.length} 条告警规则
                  </span>
                </div>
                <div className="border-border overflow-x-auto rounded-lg border">
                  <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-border bg-muted/60 text-muted-foreground border-b">
                        <th className="px-3 py-2 font-medium">告警名称</th>
                        <th className="px-3 py-2 font-medium">启停状态</th>
                        <th className="px-3 py-2 font-medium">当前严重度</th>
                        <th className="px-3 py-2 font-medium">视图与指标</th>
                        <th className="px-3 py-2 font-medium">阈值条件</th>
                        <th className="px-3 py-2 font-medium">更新时间</th>
                        <th className="px-3 py-2 font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {alerts.alerts.length === 0 ? (
                        <tr>
                          <td
                            colSpan={7}
                            className="text-muted-foreground px-3 py-6 text-center"
                          >
                            当前项目暂无配置的业务告警规则
                          </td>
                        </tr>
                      ) : (
                        alerts.alerts.map((alert) => (
                          <tr
                            key={alert.id}
                            className="border-border hover:bg-muted/30 border-b last:border-b-0"
                          >
                            <td className="px-3 py-2 font-medium">
                              {alert.name}
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`inline-block rounded-full border px-2 py-0.5 text-xs ${statusBadgeClass(alert.status)}`}
                              >
                                {statusLabel(alert.status)}
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`inline-block rounded-full border px-2 py-0.5 text-xs ${statusBadgeClass(alert.severity)}`}
                              >
                                {statusLabel(alert.severity)}
                              </span>
                            </td>
                            <td className="text-muted-foreground px-3 py-2 font-mono">
                              {alert.view} · {alert.metric}
                            </td>
                            <td className="px-3 py-2 font-mono">
                              {alert.thresholdOperator} {alert.alertThreshold}
                              {alert.warningThreshold
                                ? ` (预警 ${alert.warningThreshold})`
                                : ""}
                            </td>
                            <td className="text-muted-foreground px-3 py-2">
                              {formatClock(alert.updatedAt)}
                            </td>
                            <td className="px-3 py-2">
                              <a
                                href={alert.url}
                                target="_blank"
                                rel="noreferrer"
                                className="text-blue-600 hover:underline dark:text-blue-400"
                              >
                                打开详情
                              </a>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
        </div>
      </main>
    </div>
  );
}
