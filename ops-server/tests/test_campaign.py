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
    def test_resume_preserves_finished_sources_and_rejects_changed_targets(self):
        import campaign

        seeds = [{"key": "a"}, {"key": "b"}]
        with tempfile.TemporaryDirectory() as td, patch.object(campaign, "STATE", Path(td)):
            initial = campaign.initial_state(
                [dict(s, display=s["key"], managedId=s["key"]) for s in seeds], "case"
            )
            folder = Path(td) / "campaigns/case"
            folder.mkdir(parents=True)
            initial["devices"]["a"]["sources"] = {"netdisco": {"status": "ok"}}
            (folder / "progress.json").write_text(json.dumps(initial))
            self.assertEqual(
                campaign.initial_state(seeds, "case")["devices"]["a"]["sources"]["netdisco"]["status"],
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
                    sources={"netdisco": {"status": "ok"}, "librenms": {"status": "failed"}},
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

        with patch.object(sample, "datetime", Clock), patch.object(sample, "locked", return_value=False):
            for minute, second in ((0, 0), (0, 50), (3, 20), (3, 59), (30, 40), (33, 31), (59, 30)):
                Clock.at = datetime(2026, 1, 1, 12, minute, second)
                self.assertLess(sample.budget(), 65)
            Clock.at = datetime(2026, 1, 1, 12, 6, 0)
            self.assertGreaterEqual(sample.budget(), 65)
            with patch.object(sample, "locked", return_value=True):
                self.assertEqual(sample.budget(), 0)


if __name__ == "__main__":
    unittest.main()
