"""Explicit, per-device observer scopes; device configuration is never changed."""

from functools import lru_cache
import ipaddress
import json
from pathlib import Path
import subprocess

SITE = Path("/var/lib/ops-observers/site")


def scope_for(seed, site=SITE, provider="netdisco"):
    if provider not in ("netdisco", "librenms"):
        raise ValueError("unsupported observer")
    path = site / "source-profiles.json"
    profiles = json.loads(path.read_text()) if path.exists() else {}
    mode = profiles.get(seed["key"], {}).get(provider, "full")
    if mode not in ("full", "interfaces-fdb"):
        raise ValueError("unsupported observer scope")
    return mode


def without_vlan_membership(plugins):
    if not isinstance(plugins, list) or "Discover::VLANs" not in plugins:
        raise ValueError("installed worker list does not expose the VLAN module")
    return [p for p in plugins if p != "Discover::VLANs"]


@lru_cache(maxsize=1)
def installed_workers():
    cmd = [
        "podman",
        "exec",
        "--user",
        "netdisco",
        "--env",
        "HOME=/home/netdisco",
        "--env",
        "NETDISCO_HOME=/home/netdisco",
        "opsobs-nd-backend",
        "/home/netdisco/perl5/bin/localenv",
        "perl",
        "-MApp::Netdisco",
        "-MDancer=:script",
        "-MJSON::PP",
        "-e",
        'print JSON::PP::encode_json(Dancer::setting("worker_plugins"))',
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=True)
    return json.loads(result.stdout)


def command(seed, action, site=SITE):
    if action not in ("discover", "macsuck", "arpnip"):
        raise ValueError("only observation actions are supported")
    args = [
        "/home/netdisco/bin/netdisco-do",
        action,
        "-d",
        str(ipaddress.IPv4Address(seed["ip"])),
    ]
    if action == "discover" and scope_for(seed, site) == "interfaces-fdb":
        args += [
            "-e",
            json.dumps({"worker_plugins": without_vlan_membership(installed_workers())}),
        ]
    return args


def libre_modules(seed, site=SITE):
    modules = ["ports", "discovery-protocols", "fdb-table"]
    if scope_for(seed, site, "librenms") == "full":
        modules.insert(1, "vlans")
    if seed["key"] == "core":
        modules.append("arp-table")
    return modules


def receipt(seed, site=SITE, provider="netdisco"):
    mode = scope_for(seed, site, provider)
    return dict(
        collectionScope=mode,
        omissions=["完整 VLAN 成员关系未采集"] if mode == "interfaces-fdb" else [],
    )
