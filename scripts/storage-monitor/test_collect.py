import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import collect


class CollectorTest(unittest.TestCase):
    def test_same_device_aggregated_and_exact_threshold_reported_separately(self):
        device_one = {"langfuse_postgres_data", "langfuse_redis_data"}
        mounts = {key: Path("/fixture") / key for key in collect.VOLUMES}

        def device(mount):
            return SimpleNamespace(st_dev=1 if mount.name in device_one else 2)

        def filesystem(mount):
            return SimpleNamespace(
                f_frsize=1, f_blocks=100, f_bfree=51 if mount.name in device_one else 50
            )

        def du(*args):
            blocks = 25 if Path(args[-1]).name in device_one else 1
            return f"{blocks}\t{args[-1]}\n"

        with (
            patch.object(collect, "volume_mounts", return_value=mounts),
            patch.object(collect, "command", side_effect=du),
            patch.object(collect.os, "statvfs", side_effect=filesystem),
            patch.object(Path, "stat", autospec=True, side_effect=device),
        ):
            snapshot = collect.sample("langfuse")
        self.assertEqual(len(snapshot["filesystems"]), 2)
        by_project_size = {item["projectBytes"]: item for item in snapshot["filesystems"]}
        self.assertEqual(by_project_size[50]["volumes"], sorted(device_one))
        self.assertEqual(by_project_size[3]["usedBytes"], 50)
        captured = io.StringIO()
        with contextlib.redirect_stderr(captured):
            collect.log_alerts(snapshot)
        self.assertEqual(captured.getvalue().count("<4>"), 2)
        self.assertIn("project_volume_usage", captured.getvalue())
        self.assertIn("filesystem_usage", captured.getvalue())

    def test_failed_sample_keeps_last_good_snapshot(self):
        old_snapshot = {"sampledAt": "2026-01-01T00:00:00Z", "filesystems": []}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "status.json"
            collect.write_status(path, old_snapshot)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o644)
            with (
                patch.object(collect, "STATUS_FILE", path),
                patch.object(collect, "sample", side_effect=subprocess.CalledProcessError(1, "du")),
                patch("sys.argv", ["collect.py"]),
                contextlib.redirect_stderr(io.StringIO()) as captured,
            ):
                self.assertEqual(collect.main(), 1)
            self.assertIn("<3>Langfuse storage sample failed", captured.getvalue())
            self.assertEqual(json.loads(path.read_text()), old_snapshot)

    def test_missing_compose_volume_rejects_sample(self):
        with patch.object(collect, "command", return_value=""):
            with self.assertRaisesRegex(ValueError, "missing Compose volumes"):
                collect.volume_mounts("langfuse")


if __name__ == "__main__":
    unittest.main()
