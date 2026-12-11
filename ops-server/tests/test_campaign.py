"""Campaign bookkeeping and yield windows, with no live network calls."""

from pathlib import Path
import json
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "providers"))


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux flock collector")
class CampaignState(unittest.TestCase):
    def test_saved_archive_does_not_change_with_live_summary(self):
        import campaign_report as report
        import hashlib

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            folder = root / "campaigns/case"
            folder.mkdir(parents=True)
            detail = {"schema": 1, "records": [{"id": "old"}]}
            signature = hashlib.sha256(
                json.dumps(detail, separators=(",", ":")).encode()
            ).hexdigest()[:20]
            path = "data/relations/providers/candidates-" + signature + ".json"
            summary = {"detailPath": path, "counts": {"keys": 1}}
            for name, value in (
                ("result", {"id": "case", "after": 1}),
                ("final-summary", summary),
                ("final-records", detail),
            ):
                (folder / (name + ".json")).write_text(json.dumps(value))
            with (
                patch.object(report, "STATE", root),
                patch.object(report, "DASH", root / "web"),
            ):
                report.save(
                    root / "web/data/relations/provider-evidence.json",
                    {"counts": {"keys": 999}},
                )
                report.build("case", publish_saved=True)
                published = report.load(
                    root / "web/data/relations/campaign-summary.json"
                )
                self.assertEqual(published["counts"]["keys"], 1)
                self.assertEqual(report.load(root / "web" / path), detail)
                self.assertEqual(
                    report.load(root / "protected-snapshots.json"), [Path(path).name]
                )
                self.assertEqual(
                    report.load(root / "web/data/relations/provider-evidence.json")[
                        "counts"
                    ]["keys"],
                    999,
                )

    def test_archive_rejects_mismatched_snapshot(self):
        import campaign_report as report

        with (
            tempfile.TemporaryDirectory() as td,
            patch.object(report, "STATE", Path(td)),
        ):
            with self.assertRaises(ValueError):
                report.publish_archive(
                    Path(td),
                    {"after": 1},
                    {"detailPath": "wrong"},
                    {"schema": 1, "records": [{"id": "x"}]},
                )

    def test_resume_preserves_finished_sources_and_rejects_changed_targets(self):
        import campaign

        seeds = [{"key": "a"}, {"key": "b"}]
        with (
            tempfile.TemporaryDirectory() as td,
            patch.object(campaign, "STATE", Path(td)),
        ):
            initial = campaign.initial_state(
                [dict(s, display=s["key"], managedId=s["key"]) for s in seeds], "case"
            )
            folder = Path(td) / "campaigns/case"
            folder.mkdir(parents=True)
            initial["devices"]["a"]["sources"] = {"netdisco": {"status": "ok"}}
            (folder / "progress.json").write_text(json.dumps(initial))
            self.assertEqual(
                campaign.initial_state(seeds, "case")["devices"]["a"]["sources"][
                    "netdisco"
                ]["status"],
                "ok",
            )
            with self.assertRaises(ValueError):
                campaign.initial_state([{"key": "c"}], "case")

    def test_progress_exposes_states_and_counts_without_management_addresses(self):
        import campaign

        record = dict(
            id="case",
            startedAt="2026-01-01T10:00:00+08:00",
            state="waiting",
            completed=1,
            attempts=3,
            batches=1,
            waitSeconds=9.6,
            devices={
                "x": dict(
                    display="LAB",
                    nativeId="a",
                    sources={
                        "netdisco": {"status": "ok"},
                        "librenms": {"status": "failed"},
                    },
                )
            },
        )
        public = campaign.public_progress(record)
        self.assertEqual(public["sourcesOK"], 1)
        self.assertEqual(public["total"], 1)
        self.assertEqual(public["state"], "waiting")
        self.assertNotIn("ip", json.dumps(public).lower())

    def test_window_yields_to_both_existing_schedules(self):
        import sample
        from datetime import datetime

        class Clock:
            at = None

            @classmethod
            def now(cls):
                return cls.at

        with (
            patch.object(sample, "datetime", Clock),
            patch.object(sample, "locked", return_value=False),
        ):
            for minute, second in (
                (0, 0),
                (0, 50),
                (3, 20),
                (3, 59),
                (30, 40),
                (33, 31),
                (59, 30),
            ):
                Clock.at = datetime(2026, 1, 1, 12, minute, second)
                self.assertLess(sample.budget(), 65)
            Clock.at = datetime(2026, 1, 1, 12, 6, 0)
            self.assertGreaterEqual(sample.budget(), 65)
            with patch.object(sample, "locked", return_value=True):
                self.assertEqual(sample.budget(), 0)


if __name__ == "__main__":
    unittest.main()
