#!/usr/bin/env python3
"""Gate only the observers' private namespaces while the one-off campaign yields."""

import json
import os
import subprocess
import time
from campaign import allowed
from sample import SITE, STATE


def command(args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=8)
    if result.returncode:
        raise RuntimeError("observer egress guard failed")
    return result.stdout


def set_allowed(enabled):
    targets = json.loads((SITE / "targets.json").read_text())
    names = [t["ip"] for t in targets] if enabled else []
    import ipaddress

    values = ", ".join(str(ipaddress.IPv4Address(t)) for t in names)
    for pod in ("nd", "ln"):
        pid = command(
            ["podman", "inspect", "--format", "{{.State.Pid}}", "opsobs-" + pod + "-infra"]
        ).strip()
        if (
            not pid.isdecimal()
            or int(pid) < 2
            or os.stat("/proc/" + pid + "/ns/net").st_ino == os.stat("/proc/self/ns/net").st_ino
        ):
            raise RuntimeError("invalid network namespace")
        change = "flush set inet ops_observer registered\n"
        if names:
            change += "add element inet ops_observer registered { " + values + " }\n"
        proc = subprocess.run(
            ["nsenter", "-t", pid, "-n", "nft", "-f", "-"],
            input=change,
            capture_output=True,
            text=True,
            timeout=8,
        )
        if proc.returncode:
            raise RuntimeError("namespace update failed")


def main():
    last = None
    while True:
        p = STATE / "campaigns/full90-20261211/progress.json"
        if p.exists() and json.loads(p.read_text()).get("state") == "complete":
            set_allowed(True)
            return
        enabled = allowed() > 8
        if enabled != last:
            set_allowed(enabled)
            last = enabled
        time.sleep(2)


if __name__ == "__main__":
    main()
