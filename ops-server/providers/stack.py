#!/usr/bin/env python3
"""Start/stop two loopback-only observers using the site's explicit management list."""

import argparse
import ipaddress
import json
import os
import subprocess
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, build_opener

ROOT = Path("/var/lib/ops-observers")
SITE = ROOT / "site"
PREFIX = "opsobs-"
OWNER = "campus-readonly-observers"
PODMAN = "/usr/bin/podman"


def cli(args, check=True, timeout=120):
    p = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
    if check and p.returncode:
        msg = (p.stderr or p.stdout)[-800:]
        if (SITE / "credentials.json").is_file():
            for secret in json.loads((SITE / "credentials.json").read_text()).values():
                msg = msg.replace(str(secret), "[private]")
        raise RuntimeError(msg.strip() or "container runtime command failed")
    return p


def ctl(*args, **kwargs):
    return cli([PODMAN, *map(str, args)], **kwargs)


def image(name):
    return "localhost/ops-observer/" + name + ":pilot"


def exists(kind, name):
    return ctl(kind, "exists", name, check=False).returncode == 0


def ownership(kind, name):
    obj = json.loads(ctl(kind, "inspect", name).stdout)
    if isinstance(obj, list):
        obj = obj[0]
    labels = obj.get("Labels") if kind == "pod" else obj.get("Config", {}).get("Labels")
    if not labels or labels.get("io.campus.ops") != OWNER:
        raise ValueError("resource name owned by another deployment")


def pod(short, port, inner):
    name = PREFIX + short
    if not exists("pod", name):
        ctl(
            "pod",
            "create",
            "--name",
            name,
            "--label",
            "io.campus.ops=" + OWNER,
            "--infra-name",
            name + "-infra",
            "--network",
            "slirp4netns:allow_host_loopback=false",
            "--publish",
            f"127.0.0.1:{port}:{inner}/tcp",
            "--share",
            "ipc,net,uts",
        )
    ownership("pod", name)
    ctl("start", name + "-infra")
    pid = ctl("inspect", "--format", "{{.State.Pid}}", name + "-infra").stdout.strip()
    if (
        not pid.isdecimal()
        or int(pid) < 2
        or os.stat("/proc/" + pid + "/ns/net").st_ino == os.stat("/proc/self/ns/net").st_ino
    ):
        raise RuntimeError("dedicated network namespace missing")
    allow = [
        str(ipaddress.IPv4Address(row["ip"])) for row in json.loads((SITE / "targets.json").read_text())
    ]
    inventory = json.loads(
        Path("/srv/ops-dashboard/collector/targets.json").read_text(encoding="utf-8-sig")
    )
    if not allow or len(set(allow)) != len(allow) or not set(allow) <= {x["ip"] for x in inventory}:
        raise ValueError("source allowlist differs from registration")
    cmd = ["/usr/bin/nsenter", "-t", pid, "-n", "/usr/sbin/nft"]
    old = cli([*cmd, "list", "table", "inet", "ops_observer"], False)
    # The DNS address below belongs to the slirp4netns virtual network.
    rules = (
        ("delete table inet ops_observer\n" if old.returncode == 0 else "")
        + """table inet ops_observer {
 set registered { type ipv4_addr; elements = { %s }; }
 chain output { type filter hook output priority filter; policy drop;
   oifname "lo" accept
   meta l4proto tcp ct state established,related accept
   ip daddr @registered udp dport 161 accept
   ip daddr @registered icmp type echo-request accept
   ip daddr 10.0.2.3 udp dport 53 accept
   ip daddr 10.0.2.3 tcp dport 53 accept
 }
}
"""
        % ", ".join(allow)
    )
    p = subprocess.run([*cmd, "-f", "-"], input=rules, text=True, capture_output=True)
    if p.returncode:
        raise RuntimeError("observer-only egress policy failed: " + p.stderr[:190])
    return name


def mount(src, dest, ro=False):
    return str(src) + ":" + dest + (":ro" if ro else "")


def container(alias, podname, img, args=(), cmd=(), memory="640m", cpus="0.8"):
    name = PREFIX + alias
    if alias == "nd-backend":
        args = ["--init", *args]
    if exists("container", name):
        ownership("container", name)
        ctl("start", name)
    else:
        ctl(
            "run",
            "--pull=never",
            "-d",
            "--name",
            name,
            "--label",
            "io.campus.ops=" + OWNER,
            "--pod",
            podname,
            "--memory",
            memory,
            "--cpus",
            cpus,
            "--pids-limit",
            "512",
            "--log-opt",
            "max-size=12mb",
            *args,
            image(img),
            *cmd,
        )
    return name


def ready(name, argv, limit=125):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        if ctl("exec", name, *argv, check=False, timeout=12).returncode == 0:
            return
        if ctl("inspect", "--format", "{{.State.Running}}", name, check=False).stdout.strip() != "true":
            raise RuntimeError(name + " stopped before becoming ready")
        time.sleep(2)
    raise RuntimeError(name + " readiness timeout")


def wait_web(port):
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        try:
            with opener.open(f"http://127.0.0.1:{port}/", timeout=3) as response:
                if response.status == 200:
                    return
        except (HTTPError, OSError):
            pass
        time.sleep(2)
    raise RuntimeError("platform web readiness timeout")


def netdisco_up():
    nd = pod("nd", 15000, 5000)
    pg = container(
        "nd-pg",
        nd,
        "net-pg",
        [
            "--shm-size",
            "128m",
            "--env-file",
            SITE / "net-db.env",
            "-v",
            mount(ROOT / "nd-pg", "/var/lib/postgresql"),
        ],
    )
    ready(pg, ["pg_isready", "-h", "127.0.0.1", "-U", "netdisco", "-d", "netdisco"])
    nd_args = [
        "--env-file",
        SITE / "net-db.env",
        "-v",
        mount(ROOT / "nd-config", "/home/netdisco/environments"),
        "-v",
        mount(ROOT / "nd-logs", "/home/netdisco/logs"),
        "-v",
        mount(ROOT / "nd-local", "/home/netdisco/nd-site-local"),
    ]
    stamp = SITE / "nd-schema-ready"
    if not stamp.is_file():
        ctl(
            "run",
            "--pull=never",
            "--rm",
            "--pod",
            nd,
            "--memory",
            "896m",
            "--cpus",
            "1",
            "--user",
            "postgres",
            "--entrypoint",
            "/home/netdisco/bin/netdisco-env",
            *nd_args,
            image("net-backend"),
            "/home/netdisco/bin/netdisco-updatedb.sh",
            timeout=360,
        )
        stamp.write_text("ready\n")
    container("nd-web", nd, "net-web", nd_args, memory="640m")
    container("nd-backend", nd, "net-backend", nd_args, memory="896m")
    wait_web(15000)


def librenms_up():
    ln = pod("ln", 18084, 8000)
    maria = container(
        "ln-db",
        ln,
        "libre-db",
        ["--env-file", SITE / "lib-db.env", "-v", mount(ROOT / "ln-db", "/var/lib/mysql")],
        [
            "--innodb-buffer-pool-size=128M",
            "--max-connections=90",
            "--character-set-server=utf8mb4",
            "--collation-server=utf8mb4_unicode_ci",
            "--lower-case-table-names=0",
        ],
    )
    container(
        "ln-redis",
        ln,
        "libre-redis",
        ["-v", mount(ROOT / "redis", "/run/ops-redis", True)],
        ["redis-server", "/run/ops-redis/redis.conf"],
        "128m",
        "0.4",
    )
    ready(maria, ["healthcheck.sh", "--connect", "--innodb_initialized"])
    container(
        "ln-app",
        ln,
        "libre-app",
        ["--env-file", SITE / "lib-app.env", "-v", mount(ROOT / "ln-data", "/data")],
        memory="1152m",
        cpus="1",
    )
    wait_web(18084)


def down(stack):
    name = PREFIX + ("nd" if stack == "netdisco" else "ln")
    if exists("pod", name):
        ownership("pod", name)
        ctl("pod", "stop", "--time", "25", name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["up", "down"])
    parser.add_argument("stack", choices=["netdisco", "librenms"])
    opts = parser.parse_args()
    if opts.action == "down":
        down(opts.stack)
    elif opts.stack == "netdisco":
        netdisco_up()
    else:
        librenms_up()
