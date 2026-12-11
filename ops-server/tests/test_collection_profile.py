"""Scope changes preserve all workers except the explicitly deferred VLAN inventory."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "providers"))
import collection_profile as profiles


class CollectionScope(unittest.TestCase):
    def test_profile_omits_only_vlan_inventory_and_keeps_other_workers(self):
        workers = [
            "Discover::Properties",
            "Discover::VLANs",
            "Discover::PortProperties",
            "Macsuck",
        ]
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            (site / "source-profiles.json").write_text(
                json.dumps({"a": {"netdisco": "interfaces-fdb"}})
            )
            seed = {"key": "a", "ip": "192.0.2.1"}
            with patch.object(profiles, "installed_workers", return_value=workers):
                args = profiles.command(seed, "discover", site)
            self.assertEqual(
                json.loads(args[-1])["worker_plugins"], [workers[i] for i in (0, 2, 3)]
            )
            self.assertTrue(profiles.receipt(seed, site)["omissions"])
            self.assertNotIn("-e", profiles.command(seed, "macsuck", site))

    def test_missing_profile_keeps_full_scope_and_rejects_write_action(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            seed = {"key": "a", "ip": "192.0.2.1"}
            self.assertNotIn("-e", profiles.command(seed, "discover", site))
            self.assertEqual(profiles.receipt(seed, site)["collectionScope"], "full")
            with self.assertRaises(ValueError):
                profiles.command(seed, "portcontrol", site)

    def test_unexpected_installed_workers_fail_before_polling(self):
        with self.assertRaises(ValueError):
            profiles.without_vlan_membership(["Discover::Properties"])

    def test_libre_scope_keeps_fdb_interfaces_and_gateway_arp(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            (site / "source-profiles.json").write_text(
                json.dumps({"core": {"librenms": "interfaces-fdb"}})
            )
            seed = {"key": "core", "ip": "192.0.2.1"}
            self.assertEqual(
                profiles.libre_modules(seed, site),
                ["ports", "discovery-protocols", "fdb-table", "arp-table"],
            )
            self.assertEqual(profiles.receipt(seed, site, "netdisco")["collectionScope"], "full")
            self.assertTrue(profiles.receipt(seed, site, "librenms")["omissions"])


if __name__ == "__main__":
    unittest.main()
