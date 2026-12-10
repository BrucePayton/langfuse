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
    def test_same_device_aggregated_with_per_volume_bytes_and_tiered_thresholds(self):
        device_one = {"langfuse_postgres_data", "langfuse_redis_data"}
        mounts = {key: Path("/fixture") / key for key in collect.VOLUMES}

        def device(mount):
            return SimpleNamespace(st_dev=1 if mount.name in device_one else 2)

        def filesystem(mount):
            return SimpleNamespace(
                f_frsize=1, f_blocks=100, f_bfree=51 if mount.name in device_one else 15
            )

        def du(*args):
            name = Path(args[-1]).name
            blocks = 30 if name == "langfuse_postgres_data" else (20 if name in device_one else 1)
            return f"{blocks}\t{args[-1]}\n"

        with (
            patch.object(collect, "volume_mounts", return_value=mounts),
            patch.object(collect, "command", side_effect=du),
            patch.object(collect.os, "statvfs", side_effect=filesystem),
            patch.object(Path, "stat", autospec=True, side_effect=device),
        ):
            snapshot = collect.sample("langfuse", warn_percent=50, critical_percent=80)

        self.assertEqual(snapshot["thresholdPercent"], 50)
        self.assertEqual(snapshot["warnPercent"], 50)
        self.assertEqual(snapshot["criticalPercent"], 80)
        self.assertEqual(len(snapshot["filesystems"]), 2)
        by_project_size = {item["projectBytes"]: item for item in snapshot["filesystems"]}
        self.assertEqual(by_project_size[50]["volumes"], sorted(device_one))
        self.assertEqual(
            by_project_size[50]["volumeBytes"],
            {"langfuse_postgres_data": 30, "langfuse_redis_data": 20},
        )
        self.assertEqual(by_project_size[3]["usedBytes"], 85)

        captured = io.StringIO()
        with contextlib.redirect_stderr(captured):
            collect.log_alerts(snapshot)
        output = captured.getvalue()
        self.assertEqual(output.count("<4>"), 2)
        self.assertIn("project_volume_usage", output)
        self.assertIn("filesystem_usage", output)
        self.assertIn("severity=critical", output)

    def test_rolling_history_and_webhook_cooldown_escalation_recovery(self):
        with tempfile.TemporaryDirectory() as directory:
            status_path = Path(directory) / "status.json"
            state_path = Path(directory) / "alert-state.json"

            first = {
                "sampledAt": "2026-12-07T00:00:00Z",
                "thresholdPercent": 50,
                "warnPercent": 50,
                "criticalPercent": 80,
                "filesystems": [
                    {
                        "volumes": ["langfuse_clickhouse_data"],
                        "volumeBytes": {"langfuse_clickhouse_data": 550},
                        "capacityBytes": 1000,
                        "usedBytes": 560,
                        "projectBytes": 550,
                    }
                ],
            }
            merged_first = collect.attach_history(status_path, first)
            collect.write_status(status_path, merged_first)
            self.assertEqual(len(merged_first["history"]), 1)

            second = {
                **first,
                "sampledAt": "2026-12-07T01:00:00Z",
                "filesystems": [
                    {
                        **first["filesystems"][0],
                        "volumeBytes": {"langfuse_clickhouse_data": 610},
                        "usedBytes": 620,
                        "projectBytes": 610,
                    }
                ],
            }
            merged_second = collect.attach_history(status_path, second)
            self.assertEqual(len(merged_second["history"]), 2)

            sent = []

            def fake_post(url, payload):
                sent.append((url, payload))

            feishu_url = "https://open.feishu.cn/open-apis/bot/v2/hook/test-token"
            with patch.object(collect, "post_json", side_effect=fake_post):
                # 1) Initial warn breach sends immediately in Feishu format
                collect.dispatch_webhook_alerts(
                    merged_first, feishu_url, 3600, state_path, now_epoch=1000
                )
                self.assertEqual(len(sent), 1)
                self.assertEqual(sent[-1][1]["msg_type"], "text")
                self.assertIn("WARN", sent[-1][1]["content"]["text"])
                self.assertIn("langfuse_clickhouse_data", sent[-1][1]["content"]["text"])

                # 2) Same warn severity within cooldown is suppressed
                collect.dispatch_webhook_alerts(
                    merged_second, feishu_url, 3600, state_path, now_epoch=1900
                )
                self.assertEqual(len(sent), 1)

                # 3) Escalation to critical bypasses cooldown immediately
                critical = {
                    **second,
                    "sampledAt": "2026-12-07T01:15:00Z",
                    "filesystems": [
                        {
                            **second["filesystems"][0],
                            "volumeBytes": {"langfuse_clickhouse_data": 820},
                            "usedBytes": 850,
                            "projectBytes": 820,
                        }
                    ],
                }
                collect.dispatch_webhook_alerts(
                    critical, feishu_url, 3600, state_path, now_epoch=2000
                )
                self.assertEqual(len(sent), 2)
                self.assertIn("CRITICAL", sent[-1][1]["content"]["text"])

                # 4) Reminder fires once cooldown expires
                collect.dispatch_webhook_alerts(
                    critical, feishu_url, 3600, state_path, now_epoch=5700
                )
                self.assertEqual(len(sent), 3)

                # 5) Recovery sends resolved notification once, then stays quiet
                recovered = {
                    **second,
                    "sampledAt": "2026-12-07T03:00:00Z",
                    "filesystems": [
                        {
                            **second["filesystems"][0],
                            "volumeBytes": {"langfuse_clickhouse_data": 200},
                            "usedBytes": 300,
                            "projectBytes": 200,
                        }
                    ],
                }
                collect.dispatch_webhook_alerts(
                    recovered, feishu_url, 3600, state_path, now_epoch=6000
                )
                self.assertEqual(len(sent), 4)
                self.assertIn("RESOLVED", sent[-1][1]["content"]["text"])

                collect.dispatch_webhook_alerts(
                    recovered, feishu_url, 3600, state_path, now_epoch=7000
                )
                self.assertEqual(len(sent), 4)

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

    def test_inode_exhaustion_alerts_even_when_byte_usage_is_low(self):
        mounts = {key: Path("/fixture") / key for key in collect.VOLUMES}

        def device(_mount):
            return SimpleNamespace(st_dev=1)

        def filesystem(_mount):
            return SimpleNamespace(
                f_frsize=1024,
                f_blocks=1000,
                f_bfree=900,
                f_files=10000,
                f_ffree=1200,
            )

        def du(*args):
            return f"1024\t{args[-1]}\n"

        with (
            patch.object(collect, "volume_mounts", return_value=mounts),
            patch.object(collect, "command", side_effect=du),
            patch.object(collect.os, "statvfs", side_effect=filesystem),
            patch.object(Path, "stat", autospec=True, side_effect=device),
        ):
            snapshot = collect.sample("langfuse", warn_percent=50, critical_percent=80)

        fs = snapshot["filesystems"][0]
        self.assertEqual(fs["inodesTotal"], 10000)
        self.assertEqual(fs["inodesUsed"], 8800)

        breaches = collect.evaluate_breaches(snapshot)
        self.assertEqual(len(breaches), 1)
        self.assertEqual(breaches[0]["reason"], "filesystem_inode_usage")
        self.assertEqual(breaches[0]["severity"], "critical")

        sent = []
        with tempfile.TemporaryDirectory() as directory:
            state_path = Path(directory) / "alert-state.json"
            with patch.object(collect, "post_json", side_effect=lambda u, p: sent.append((u, p))):
                collect.dispatch_webhook_alerts(
                    snapshot,
                    "https://open.feishu.cn/open-apis/bot/v2/hook/test-token",
                    3600,
                    state_path,
                    now_epoch=1000,
                )
        self.assertEqual(len(sent), 1)
        self.assertIn("Inode: 8,800 / 10,000 (88.0%)", sent[0][1]["content"]["text"])
        self.assertIn("filesystem_inode_usage>=80%(critical)", sent[0][1]["content"]["text"])


if __name__ == "__main__":
    unittest.main()
