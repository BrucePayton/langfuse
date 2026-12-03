#!/usr/bin/env python3
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone


VOLUMES = {
    "langfuse_postgres_data",
    "langfuse_clickhouse_data",
    "langfuse_clickhouse_logs",
    "langfuse_minio_data",
    "langfuse_redis_data",
}
STATUS_FILE = Path("/var/lib/langfuse-storage-monitor/status.json")


def command(*args):
    return subprocess.run(
        args, check=True, capture_output=True, text=True, timeout=600
    ).stdout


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


def sample(project):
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
            grouped[device] = {
                "volumes": [],
                "capacityBytes": capacity,
                "usedBytes": used,
                "projectBytes": 0,
            }
        allocated = int(command("du", "-sx", "-B1", "--", str(mount)).split("\t", 1)[0])
        if allocated < 0:
            raise ValueError(f"invalid allocated size for {key}")
        grouped[device]["volumes"].append(key)
        grouped[device]["projectBytes"] += allocated
    return {
        "sampledAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "thresholdPercent": 50,
        "filesystems": list(grouped.values()),
    }


def write_status(path, snapshot):
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, delete=False
    ) as output:
        try:
            json.dump(snapshot, output, separators=(",", ":"))
            output.write("\n")
            os.fchmod(output.fileno(), 0o644)
            output.flush()
            os.fsync(output.fileno())
            output.close()
            os.replace(output.name, path)
        finally:
            Path(output.name).unlink(missing_ok=True)


def log_alerts(snapshot):
    for filesystem in snapshot["filesystems"]:
        capacity = filesystem["capacityBytes"]
        for field, reason in (
            ("projectBytes", "project_volume_usage"),
            ("usedBytes", "filesystem_usage"),
        ):
            if filesystem[field] * 2 >= capacity:
                keys = ",".join(filesystem["volumes"])
                print(
                    f"<4>Langfuse storage alert: {reason} reached 50%; "
                    f"volumes={keys} bytes={filesystem[field]} capacityBytes={capacity}",
                    file=sys.stderr,
                )


def main():
    parser = argparse.ArgumentParser(description="Sample Langfuse Docker volume storage.")
    parser.add_argument("--project", default="langfuse", help="Docker Compose project name")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", args.project):
        parser.error("invalid Compose project name")
    try:
        snapshot = sample(args.project)
        log_alerts(snapshot)
        write_status(STATUS_FILE, snapshot)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"<3>Langfuse storage sample failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
