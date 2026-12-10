#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


VOLUMES = {
    "langfuse_postgres_data",
    "langfuse_clickhouse_data",
    "langfuse_clickhouse_logs",
    "langfuse_minio_data",
    "langfuse_redis_data",
}
STATUS_FILE = Path("/var/lib/langfuse-storage-monitor/status.json")
ALERT_STATE_FILE = Path("/var/lib/langfuse-storage-monitor/alert-state.json")
DEFAULT_WARN_PERCENT = 50
DEFAULT_CRITICAL_PERCENT = 80
DEFAULT_COOLDOWN_SECONDS = 21600
MAX_HISTORY_POINTS = 96
SEVERITY_RANK = {"ok": 0, "warn": 1, "critical": 2}


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(
            req.full_url, code, "redirects are disabled for storage webhooks", headers, fp
        )


def command(*args):
    return subprocess.run(
        args, check=True, capture_output=True, text=True, timeout=600
    ).stdout


def _format_bytes(num_bytes):
    value = float(num_bytes)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(value) < 1024.0 or unit == "TiB":
            return f"{int(value)} B" if unit == "B" else f"{value:.2f} {unit}"
        value /= 1024.0
    return f"{value:.2f} TiB"


def _parse_percent(raw, default):
    if raw in (None, ""):
        return default
    value = int(raw)
    if not 1 <= value <= 100:
        raise ValueError(f"threshold percent out of range (1..100): {value}")
    return value


def _parse_cooldown(raw, default=DEFAULT_COOLDOWN_SECONDS):
    if raw in (None, ""):
        return default
    value = int(raw)
    if not 0 <= value <= 7 * 86400:
        raise ValueError(f"cooldown seconds out of range: {value}")
    return value


def volume_mounts(project):
    names = command(
        "docker", "volume", "ls", "--quiet", "--filter",
        f"label=com.docker.compose.project={project}",
    ).splitlines()
    mounts = {}
    if names:
        for volume in json.loads(command("docker", "volume", "inspect", "--", *names)):
            key = (volume.get("Labels") or {}).get("com.docker.compose.volume")
            if key not in VOLUMES:
                continue
            if key in mounts:
                raise ValueError(f"multiple Docker volumes for {key}")
            if volume["Driver"] != "local":
                raise ValueError(f"unsupported Docker volume driver for {key}")
            mount = Path(volume["Mountpoint"])
            if not mount.is_absolute():
                raise ValueError(f"missing absolute Docker mountpoint for {key}")
            mounts[key] = mount
    if mounts.keys() != VOLUMES:
        raise ValueError(f"missing Compose volumes: {', '.join(sorted(VOLUMES - mounts.keys()))}")
    return mounts


def sample(project, warn_percent=DEFAULT_WARN_PERCENT, critical_percent=DEFAULT_CRITICAL_PERCENT):
    if not (1 <= warn_percent <= critical_percent <= 100):
        raise ValueError("warn_percent must be <= critical_percent within 1..100")
    grouped = {}
    for key, mount in sorted(volume_mounts(project).items()):
        device = mount.stat().st_dev
        if device not in grouped:
            filesystem = os.statvfs(mount)
            block_size = filesystem.f_frsize
            capacity = filesystem.f_blocks * block_size
            used = (filesystem.f_blocks - filesystem.f_bfree) * block_size
            if not 0 <= used <= capacity or capacity <= 0:
                raise ValueError(f"invalid filesystem statistics for {key}")
            entry = {
                "volumes": [],
                "volumeBytes": {},
                "capacityBytes": capacity,
                "usedBytes": used,
                "projectBytes": 0,
            }
            inodes_total = int(getattr(filesystem, "f_files", 0) or 0)
            inodes_free = int(getattr(filesystem, "f_ffree", 0) or 0)
            if inodes_total > 0:
                inodes_used = inodes_total - inodes_free
                if not 0 <= inodes_used <= inodes_total:
                    raise ValueError(f"invalid filesystem inode statistics for {key}")
                entry["inodesTotal"] = inodes_total
                entry["inodesUsed"] = inodes_used
            grouped[device] = entry
        allocated = int(command("du", "-sx", "-B1", "--", str(mount)).split("\t", 1)[0])
        if allocated < 0:
            raise ValueError(f"invalid allocated size for {key}")
        grouped[device]["volumes"].append(key)
        grouped[device]["volumeBytes"][key] = allocated
        grouped[device]["projectBytes"] += allocated
    return {
        "sampledAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "thresholdPercent": warn_percent,
        "warnPercent": warn_percent,
        "criticalPercent": critical_percent,
        "filesystems": list(grouped.values()),
    }


def _compact_history_entry(snapshot):
    entries = []
    for fs in snapshot.get("filesystems") or []:
        item = {
            "volumes": list(fs["volumes"]),
            "capacityBytes": int(fs["capacityBytes"]),
            "usedBytes": int(fs["usedBytes"]),
            "projectBytes": int(fs["projectBytes"]),
        }
        inodes_total = int(fs.get("inodesTotal") or 0)
        if inodes_total > 0 and fs.get("inodesUsed") is not None:
            item["inodesTotal"] = inodes_total
            item["inodesUsed"] = int(fs["inodesUsed"])
        entries.append(item)
    return {
        "sampledAt": snapshot["sampledAt"],
        "filesystems": entries,
    }


def attach_history(path, snapshot, max_points=MAX_HISTORY_POINTS):
    history = []
    try:
        previous = json.loads(Path(path).read_text(encoding="utf-8"))
        raw_history = previous.get("history")
        if isinstance(raw_history, list):
            for item in raw_history:
                if isinstance(item, dict) and isinstance(item.get("sampledAt"), str) and isinstance(
                    item.get("filesystems"), list
                ):
                    history.append(item)
        elif isinstance(previous.get("sampledAt"), str) and isinstance(
            previous.get("filesystems"), list
        ):
            history.append(_compact_history_entry(previous))
    except (OSError, ValueError, TypeError):
        history = []

    current = _compact_history_entry(snapshot)
    history = [item for item in history if item.get("sampledAt") != current["sampledAt"]]
    history.append(current)
    return {**snapshot, "history": history[-max_points:]}


def _atomic_write_json(path, payload, mode):
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, delete=False
    ) as output:
        try:
            json.dump(payload, output, separators=(",", ":"))
            output.write("\n")
            os.fchmod(output.fileno(), mode)
            output.flush()
            os.fsync(output.fileno())
            output.close()
            os.replace(output.name, path)
        finally:
            Path(output.name).unlink(missing_ok=True)


def write_status(path, snapshot):
    _atomic_write_json(Path(path), snapshot, 0o644)


def evaluate_breaches(snapshot):
    warn_percent = int(snapshot.get("warnPercent") or snapshot.get("thresholdPercent") or DEFAULT_WARN_PERCENT)
    critical_percent = int(snapshot.get("criticalPercent") or DEFAULT_CRITICAL_PERCENT)
    breaches = []
    for filesystem in snapshot.get("filesystems") or []:
        capacity = filesystem["capacityBytes"]
        for field, reason in (
            ("projectBytes", "project_volume_usage"),
            ("usedBytes", "filesystem_usage"),
        ):
            value = filesystem[field]
            if value * 100 >= capacity * critical_percent:
                breaches.append(
                    {
                        "severity": "critical",
                        "thresholdPercent": critical_percent,
                        "reason": reason,
                        "volumes": filesystem["volumes"],
                        "volumeBytes": filesystem.get("volumeBytes") or {},
                        "bytes": value,
                        "capacityBytes": capacity,
                    }
                )
            elif value * 100 >= capacity * warn_percent:
                breaches.append(
                    {
                        "severity": "warn",
                        "thresholdPercent": warn_percent,
                        "reason": reason,
                        "volumes": filesystem["volumes"],
                        "volumeBytes": filesystem.get("volumeBytes") or {},
                        "bytes": value,
                        "capacityBytes": capacity,
                    }
                )
        inodes_total = int(filesystem.get("inodesTotal") or 0)
        inodes_used = filesystem.get("inodesUsed")
        if inodes_total > 0 and inodes_used is not None:
            inodes_used = int(inodes_used)
            if inodes_used * 100 >= inodes_total * critical_percent:
                breaches.append(
                    {
                        "severity": "critical",
                        "thresholdPercent": critical_percent,
                        "reason": "filesystem_inode_usage",
                        "volumes": filesystem["volumes"],
                        "volumeBytes": filesystem.get("volumeBytes") or {},
                        "bytes": filesystem["usedBytes"],
                        "capacityBytes": capacity,
                        "inodesUsed": inodes_used,
                        "inodesTotal": inodes_total,
                    }
                )
            elif inodes_used * 100 >= inodes_total * warn_percent:
                breaches.append(
                    {
                        "severity": "warn",
                        "thresholdPercent": warn_percent,
                        "reason": "filesystem_inode_usage",
                        "volumes": filesystem["volumes"],
                        "volumeBytes": filesystem.get("volumeBytes") or {},
                        "bytes": filesystem["usedBytes"],
                        "capacityBytes": capacity,
                        "inodesUsed": inodes_used,
                        "inodesTotal": inodes_total,
                    }
                )
    return breaches


def log_alerts(snapshot):
    for breach in evaluate_breaches(snapshot):
        keys = ",".join(breach["volumes"])
        inode_suffix = ""
        if "inodesTotal" in breach and "inodesUsed" in breach:
            inode_suffix = (
                f" inodesUsed={breach['inodesUsed']} inodesTotal={breach['inodesTotal']}"
            )
        print(
            f"<4>Langfuse storage alert: {breach['reason']} reached {breach['thresholdPercent']}%; "
            f"severity={breach['severity']} volumes={keys} "
            f"bytes={breach['bytes']} capacityBytes={breach['capacityBytes']}{inode_suffix}",
            file=sys.stderr,
        )


def post_json(url, payload):
    parsed = urllib.parse.urlsplit(url)
    if (
        parsed.scheme not in ("https", "http")
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise ValueError("invalid storage alert webhook URL")
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    opener = urllib.request.build_opener(_NoRedirectHandler)
    with opener.open(request, timeout=10) as response:
        if response.status >= 400:
            raise ValueError(f"webhook returned HTTP {response.status}")


def _build_webhook_payload(url, message, event, severity, snapshot):
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if host.endswith("feishu.cn") or host.endswith("larksuite.com"):
        return {"msg_type": "text", "content": {"text": message}}
    if host.endswith("dingtalk.com") or host.endswith("weixin.qq.com"):
        return {"msgtype": "text", "text": {"content": message}}
    return {
        "text": message,
        "event": event,
        "severity": severity,
        "sampledAt": snapshot.get("sampledAt"),
        "warnPercent": snapshot.get("warnPercent"),
        "criticalPercent": snapshot.get("criticalPercent"),
        "filesystems": snapshot.get("filesystems"),
    }


def _format_alert_message(project, transition, severity, snapshot, breaches):
    header = {
        "trigger": f"[Langfuse 存储预警 - {severity.upper()}]",
        "escalated": f"[Langfuse 存储预警升级 - {severity.upper()}]",
        "reminder": f"[Langfuse 存储持续超阈值 - {severity.upper()}]",
        "resolved": "[Langfuse 存储恢复 - RESOLVED]",
    }[transition]
    lines = [
        f"{header} 项目={project} 采样时间={snapshot.get('sampledAt')}",
    ]
    for fs in snapshot.get("filesystems") or []:
        cap = fs["capacityBytes"]
        used_pct = (fs["usedBytes"] / cap * 100) if cap else 0.0
        proj_pct = (fs["projectBytes"] / cap * 100) if cap else 0.0
        inode_part = ""
        inodes_total = int(fs.get("inodesTotal") or 0)
        if inodes_total > 0 and fs.get("inodesUsed") is not None:
            inodes_used = int(fs["inodesUsed"])
            inode_pct = inodes_used / inodes_total * 100
            inode_part = f"，Inode: {inodes_used:,} / {inodes_total:,} ({inode_pct:.1f}%)"
        lines.append(
            f"- 磁盘总占用: {_format_bytes(fs['usedBytes'])} / {_format_bytes(cap)} ({used_pct:.1f}%)，"
            f"Langfuse 数据卷: {_format_bytes(fs['projectBytes'])} ({proj_pct:.1f}%){inode_part}"
        )
        vol_bytes = fs.get("volumeBytes") or {}
        if vol_bytes:
            ordered = sorted(vol_bytes.items(), key=lambda kv: (-kv[1], kv[0]))
            top_parts = ", ".join(f"{name}={_format_bytes(size)}" for name, size in ordered[:3])
            lines.append(f"  分卷明细(Top): {top_parts}")
    if breaches:
        reasons = ", ".join(
            f"{b['reason']}>={b['thresholdPercent']}%({b['severity']})" for b in breaches
        )
        lines.append(f"触发原因: {reasons}")
    return "\n".join(lines)


def dispatch_webhook_alerts(
    snapshot,
    webhook_url,
    cooldown_seconds=DEFAULT_COOLDOWN_SECONDS,
    state_path=ALERT_STATE_FILE,
    now_epoch=None,
    project="langfuse",
):
    if not webhook_url:
        return False
    now_ts = int(time.time() if now_epoch is None else now_epoch)
    breaches = evaluate_breaches(snapshot)
    curr_severity = "ok"
    for breach in breaches:
        if SEVERITY_RANK[breach["severity"]] > SEVERITY_RANK[curr_severity]:
            curr_severity = breach["severity"]

    prev_severity = "ok"
    last_sent_at = 0
    try:
        prev = json.loads(Path(state_path).read_text(encoding="utf-8"))
        if prev.get("severity") in SEVERITY_RANK:
            prev_severity = prev["severity"]
        last_sent_at = int(prev.get("lastSentAt") or 0)
    except (OSError, ValueError, TypeError):
        pass

    transition = None
    if curr_severity != "ok":
        if prev_severity == "ok":
            transition = "trigger"
        elif SEVERITY_RANK[curr_severity] > SEVERITY_RANK[prev_severity]:
            transition = "escalated"
        elif now_ts - last_sent_at >= cooldown_seconds:
            transition = "reminder"
    elif prev_severity != "ok":
        transition = "resolved"

    if transition is None:
        return False

    message = _format_alert_message(project, transition, curr_severity, snapshot, breaches)
    payload = _build_webhook_payload(webhook_url, message, transition, curr_severity, snapshot)
    post_json(webhook_url, payload)
    _atomic_write_json(
        Path(state_path),
        {
            "severity": curr_severity,
            "lastSentAt": now_ts,
            "sampledAt": snapshot.get("sampledAt"),
            "lastTransition": transition,
        },
        0o600,
    )
    return True


def main():
    parser = argparse.ArgumentParser(description="Sample Langfuse Docker volume storage.")
    parser.add_argument("--project", default="langfuse", help="Docker Compose project name")
    parser.add_argument(
        "--warn-percent",
        default=os.environ.get("LANGFUSE_STORAGE_WARN_PERCENT", ""),
        help="Warning threshold percentage (default 50)",
    )
    parser.add_argument(
        "--critical-percent",
        default=os.environ.get("LANGFUSE_STORAGE_CRITICAL_PERCENT", ""),
        help="Critical threshold percentage (default 80)",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", args.project):
        parser.error("invalid Compose project name")
    try:
        warn_percent = _parse_percent(args.warn_percent, DEFAULT_WARN_PERCENT)
        critical_percent = _parse_percent(
            args.critical_percent, max(DEFAULT_CRITICAL_PERCENT, warn_percent)
        )
        cooldown_seconds = _parse_cooldown(
            os.environ.get("LANGFUSE_STORAGE_ALERT_COOLDOWN_SECONDS", "")
        )
        webhook_url = os.environ.get("LANGFUSE_STORAGE_ALERT_WEBHOOK_URL", "").strip()

        raw_snapshot = sample(
            args.project, warn_percent=warn_percent, critical_percent=critical_percent
        )
        snapshot = attach_history(STATUS_FILE, raw_snapshot)
        log_alerts(snapshot)
        write_status(STATUS_FILE, snapshot)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"<3>Langfuse storage sample failed: {error}", file=sys.stderr)
        return 1

    if webhook_url:
        try:
            dispatch_webhook_alerts(
                snapshot,
                webhook_url=webhook_url,
                cooldown_seconds=cooldown_seconds,
                state_path=ALERT_STATE_FILE,
                project=args.project,
            )
        except (OSError, ValueError, urllib.error.URLError) as error:
            print(f"<3>Langfuse storage webhook failed: {error}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
