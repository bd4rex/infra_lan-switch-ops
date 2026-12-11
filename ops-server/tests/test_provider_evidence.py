"""Small synthetic regressions for cross-provider semantics; these never contact a device."""

import json
import sys
import unittest
import tempfile
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "providers"))
from adapters import librenms, timestamp, valid_mac
from merge_evidence import aggregate

T = "2026-12-11T09:00:00+08:00"
T1 = "2026-12-11T09:03:00+08:00"
MAC = "020000000001"
OTHER = "020000000002"
SW = {"key": "example", "ip": "192.0.2.1", "display": "LAB", "managedId": "device", "scope": "a"}


def row(hw=MAC, vlan=15, port="GE1/0/7", t=T):
    return dict(mac=hw, vlan=vlan, port=port, first=t, at=t, ips=[], vendor="", inter=False)


def platform(rows, issue=None):
    return dict(
        observedAt=T,
        apiAt=T1,
        raw=len(rows),
        rows=rows,
        apiIssue=issue,
        pollStatus="ok",
        links=[],
        arp=[],
    )


def compare(nd, ln, native=None, state=None, issue=None):
    cache = {"example": {"netdisco": platform(nd, issue), "librenms": platform(ln)}}
    return aggregate([SW], cache, native or {}, state or {}, b"T" * 32)


class Providers(unittest.TestCase):
    def test_wireless_radio_is_not_a_wired_access_port(self):
        native = {"nodes": [dict(id="device", category="基础设备", tier=2)]}
        wireless = dict(row(), attachment="wireless", accessPoint="LAB-AP", radio="1")
        _, records, _, _, counts = compare([wireless], [wireless], native)
        self.assertEqual(counts["uniquePortKeys"], 0)
        loc = records[0]["locations"][0]
        self.assertEqual(loc["direction"], "无线 AP 关联")
        self.assertEqual(loc["accessPoint"], "LAB-AP")
        self.assertFalse(loc["accessHint"])

    def test_two_access_ports_are_not_a_unique_location(self):
        native = {"nodes": [dict(id="device", category="基础设备", tier=2)]}
        left = [row(port="GE1/0/7"), row(port="GE1/0/8")]
        _, records, _, _, counts = compare(left, left, native)
        self.assertEqual(counts["accessHints"], 1)
        self.assertEqual(counts["uniquePortKeys"], 0)
        self.assertEqual(counts["ambiguousPortKeys"], 1)
        self.assertEqual(records[0]["locationStatus"], "多处接入口线索")
        result = compare([row()], [row()], native)[4]
        self.assertEqual(result["uniquePortKeys"], 1)

    def test_site_template_keeps_scope_and_authentication_restrictions(self):
        import prepare_site

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            rows = [
                dict(key=k, ip="192.0.2." + str(i + 10)) for i, k in enumerate(("core", "A", "B", "C"))
            ]
            (base / "site").mkdir()
            (base / "collector").mkdir()
            (base / "relations/site").mkdir(parents=True)
            for f in (base / "site/targets.json", base / "collector/targets.json"):
                f.write_text(json.dumps(rows))
            (base / "relations/site/.snmp-community").write_text("example-only")
            with (
                patch.object(prepare_site, "root", base),
                patch.object(prepare_site, "site", base / "site"),
                patch.object(prepare_site, "base", base),
                patch.object(prepare_site.os, "chown", create=True),
            ):
                prepare_site.main()
            cfg = (base / "nd-config/deployment.yml").read_text()
            self.assertIn("\nno_auth: false\n", cfg)
            self.assertIn("\nschedule: null\n", cfg)
            self.assertIn("\ndiscover_neighbors: false\n", cfg)
            allow = json.loads(
                next(l.split(": ", 1)[1] for l in cfg.splitlines() if l.startswith("devices_only: "))
            )
            self.assertEqual(set(allow), {s["ip"] + "/32" for s in rows})
            self.assertIn("['icmp_check'] = false", (base / "ln-data/config/90-pilot.php").read_text())
            self.assertNotIn(
                "example-only", json.dumps(json.loads((base / "site/versions.json").read_text()))
            )

    def test_shared_port_is_direction_and_duplicate_rows_do_not_inflate(self):
        data, r, _, _, stats = compare(
            [row(), row(), row(OTHER)], [row(port="GigabitEthernet1/0/7", t=T1)]
        )
        self.assertEqual(data[0]["overlap"], 1)
        self.assertEqual(stats["keys"], 2)
        self.assertEqual(stats["nearBoth"], 1)
        self.assertTrue(all(v["locations"][0]["direction"] == "共享学习方向" for v in r))

    def test_reverse_lldp_marks_a_transit_from_other_port(self):
        native = {
            "nodes": [dict(id="device", category="基础设备"), dict(id="gateway", category="基础设备")],
            "edges": [
                dict(
                    kind="lldp",
                    a="gateway",
                    b="device",
                    aPort="XGE1/0/2",
                    bPort="GigabitEthernet1/0/7",
                    current=True,
                )
            ],
        }
        _, r, _, _, _ = compare([row()], [row()], native)
        self.assertEqual(r[0]["locations"][0]["direction"], "互联或聚合方向")

    def test_edge_hint_needs_both_sources_access_role_and_a_single_address(self):
        native = {"nodes": [dict(id="device", category="基础设备", tier=2)]}
        match = compare([row()], [row(t=T1)], native)
        self.assertEqual(match[4]["accessHints"], 1)
        self.assertEqual(compare([row()], [], native)[4]["accessHints"], 0)
        self.assertEqual(compare([row(), row(OTHER)], [row()], native)[4]["accessHints"], 0)
        self.assertEqual(compare([row()], [row()], native, issue="API未取得")[4]["accessHints"], 0)
        native["nodes"][0]["tier"] = 0
        self.assertEqual(compare([row()], [row()], native)[4]["accessHints"], 0)

    def test_vlan_and_time_limit(self):
        s, r, _, _, v = compare([row(), row(vlan=None)], [row(vlan=16), row(vlan=None)])
        self.assertEqual(s[0]["overlap"], 0)
        self.assertEqual(v["keys"], 3)
        self.assertEqual(v["nearBoth"], 0)
        self.assertFalse(any(x["locations"][0]["near"] for x in r))
        s, _, _, _, v = compare([row(t="2026-12-11T08:40:00+08:00")], [row()])
        self.assertEqual(s[0]["overlap"], 1)
        self.assertEqual(v["nearBoth"], 0)

    def test_stale_source_is_not_promoted_and_address_alone_does_not_bind(self):
        native = {
            "nodes": [dict(id="p", category="登记外设", scope="a", address="192.0.2.9")],
            "finishedAt": T,
        }
        p = platform([row()])
        p["arp"] = [dict(mac=MAC, ip="192.0.2.9", vlan=15, context="")]
        q = platform([row()], "test error")
        seeds, records, _, links, _ = aggregate(
            [SW], {"example": {"netdisco": q, "librenms": p}}, native, {}, b"S" * 32
        )
        self.assertTrue(records[0]["registeredAddressHint"])
        self.assertEqual(links, {})
        self.assertIsNone(seeds[0]["nearOverlap"])
        self.assertFalse(records[0]["locations"][0]["near"])

    def test_hardware_binding_requires_one_domain_and_no_conflict(self):
        native = {
            "nodes": [
                dict(id="p", category="登记外设", scope="a"),
                dict(id="x", category="登记外设", scope="b"),
            ],
            "finishedAt": T,
        }
        state = {
            i: {"device": {"status": "complete", "observedAt": T, "hardware": MAC}} for i in ("p", "x")
        }
        self.assertIn("p", compare([row()], [row()], native, state)[3])
        native["nodes"][1]["scope"] = "a"
        _, r, _, bindings, _ = compare([row()], [row()], native, state)
        self.assertFalse(bindings)
        self.assertTrue(r[0]["identityConflict"])

    def test_public_peer_identifier_is_masked(self):
        x = platform([row()])
        x["links"] = [
            dict(
                peer="LAB",
                peerIp="192.0.2.7",
                port="GE1/0/9",
                peerPort="02:00:00:00:00:02",
                protocol="LLDP",
            )
        ]
        n = {"nodes": [dict(id="d2", category="基础设备", address="192.0.2.7", scope="a", name="LAB")]}
        src, r, private, _, _ = aggregate([SW], {"example": {"netdisco": x}}, n, {}, b"Z" * 32)
        self.assertEqual(len(src[0]["links"]), 1)
        self.assertNotIn("02:00:", json.dumps(src))
        self.assertNotIn(MAC, json.dumps(r))
        self.assertEqual(private[r[0]["id"]]["mac"], MAC)

    def test_libre_needs_port_mapping_and_normalizes_utc(self):
        class API:
            def get(self, path):
                if path.endswith("/fdb"):
                    return dict(
                        status="ok",
                        ports_fdb=[
                            dict(
                                mac_address=MAC,
                                vlan=15,
                                port_id=21,
                                device_id=7,
                                updated_at="2026-12-11T01:03:00Z",
                            ),
                            dict(mac_address=OTHER, vlan=15, port_id=24, device_id=7),
                        ],
                    )
                if "/ports?" in path:
                    return dict(status="ok", ports=[dict(port_id=21, ifName="GE1/0/7")])
                if path.endswith("/links"):
                    return dict(status="ok", links=[])
                return dict(
                    status="ok", devices=[dict(device_id=7, hostname=SW["ip"], last_discovered=T)]
                )

        d = librenms(API(), SW, set())
        self.assertEqual(d["raw"], 2)
        self.assertEqual(len(d["rows"]), 1)
        self.assertEqual(d["rows"][0]["at"], T1)
        self.assertEqual(d["rows"][0]["port"], "GE1/0/7")
        self.assertIsNone(valid_mac("ff:ff:ff:ff:ff:ff"))
        self.assertEqual(timestamp("2026-12-11 09:00:00"), T)


if __name__ == "__main__":
    unittest.main()
