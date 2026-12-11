"""Create private first-install settings from the operator-approved registered targets."""

import ipaddress
import json
import os
import secrets
from pathlib import Path

root = Path("/var/lib/ops-observers")
site = root / "site"


def dump(p, v, mode=0o600, owner=None):
    if p.exists():
        return
    with os.fdopen(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode), "w", encoding="utf-8") as f:
        f.write(v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, indent=2))
    if owner is not None:
        os.chown(p, *owner)


def load(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))


base = Path("/srv/ops-dashboard")


def main():
    site.mkdir(mode=0o700, parents=True, exist_ok=True)
    targets = load(base / "collector/targets.json")
    rows = load(site / "targets.json")
    if (
        not rows
        or len({s["ip"] for s in rows}) != len(rows)
        or len({s["key"] for s in rows}) != len(rows)
    ):
        raise ValueError("需明确选择互不重复的已登记来源")
    if sum(s["key"] == "core" for s in rows) != 1:
        raise ValueError("需指定一个 core 网关")
    if not all(any(str(ipaddress.IPv4Address(r["ip"])) == v["ip"] for v in targets) for r in rows):
        raise ValueError("清单超出登记范围")
    dump(
        site / "credentials.json",
        {
            k: secrets.token_hex(24)
            for k in ("pg", "maria", "mariaroot", "ndadmin", "lnadmin", "lnreadpass", "redis")
        },
    )
    versions = {
        item["alias"]: item["version"] for item in load(Path(__file__).with_name("images.lock.json"))
    }
    dump(
        site / "versions.json", {"netdisco": versions["net-backend"], "librenms": versions["libre-app"]}
    )
    c = load(site / "credentials.json")
    sec = (base / "relations/site/.snmp-community").read_text().rstrip("\r\n")
    if not sec or "\n" in sec:
        raise ValueError("缺少有效的单行只读配置")
    dump(
        site / "net-db.env",
        "\n".join(
            [
                "NETDISCO_DB_NAME=netdisco",
                "NETDISCO_DB_USER=netdisco",
                "NETDISCO_DB_HOST=127.0.0.1",
                "NETDISCO_DB_PORT=5432",
                "NETDISCO_DB_PASS=" + c["pg"],
                "NETDISCO_CURRENT_PG_VERSION=18",
                "DEPLOY_ADMIN_USER=NO",
                "TZ=Asia/Shanghai",
            ]
        )
        + "\n",
    )
    dump(
        site / "lib-db.env",
        "\n".join(
            [
                "MARIADB_DATABASE=librenms",
                "MARIADB_USER=librenms",
                "MARIADB_PASSWORD=" + c["maria"],
                "MARIADB_ROOT_PASSWORD=" + c["mariaroot"],
                "TZ=Asia/Shanghai",
            ]
        )
        + "\n",
    )
    dump(
        site / "lib-app.env",
        "\n".join(
            [
                "TZ=Asia/Shanghai",
                "PUID=1000",
                "PGID=1000",
                "DB_HOST=127.0.0.1",
                "DB_PORT=3306",
                "DB_NAME=librenms",
                "DB_USER=librenms",
                "DB_TIMEOUT=120",
                "DB_PASSWORD=" + c["maria"],
                "REDIS_HOST=127.0.0.1",
                "CACHE_DRIVER=redis",
                "SESSION_DRIVER=redis",
                "REDIS_PASSWORD=" + c["redis"],
                "LIBRENMS_SNMP_COMMUNITY=" + sec,
                "LIBRENMS_WEATHERMAP=false",
                "MEMORY_LIMIT=384M",
                "OPCACHE_MEM_SIZE=128",
            ]
        )
        + "\n",
    )
    for name, who in [
        ("nd-config", 901),
        ("nd-logs", 901),
        ("nd-local", 901),
        ("nd-pg", 70),
        ("ln-db", None),
        ("ln-data", 1000),
        ("redis", 999),
    ]:
        p = root / name
        p.mkdir(mode=0o700, exist_ok=True)
        if who is not None:
            os.chown(p, who, who)
    allow = [d["ip"] + "/32" for d in rows]
    j = json.dumps
    nd = """database:
  name: netdisco
  user: netdisco
  host: 127.0.0.1
  port: 5432
  pass: %s
no_auth: false
safe_password_store: true
allow_permanent_tokens: true
enable_nonadmin_actions: false
discover_neighbors: false
discover_routed_neighbors: false
discover_waps: false
discover_phones: false
devices_only: %s
discover_only: %s
nbtstat_no: ["group:__ANY__"]
snmpver: 2
snmptimeout: 1500000
snmpretries: 1
device_auth:
  - tag: authorized_read_only
    community: %s
    read: true
    write: false
    only: %s
community_rw: []
workers:
  tasks: 1
  timeout: 180
dns:
  max_outstanding: 2
  no: ["group:__ANY__"]
schedule: null
""" % (j(c["pg"]), j(allow), j(allow), j(sec), j(allow))
    dump(root / "nd-config/deployment.yml", nd, 0o600, (901, 901))
    lc = root / "ln-data/config"
    lc.mkdir(mode=0o750, exist_ok=True)
    os.chown(lc, 1000, 1000)
    cfg = """<?php
$config['autodiscovery']['xdp'] = false;
$config['autodiscovery']['ospf'] = false;
$config['autodiscovery']['ospfv3'] = false;
$config['autodiscovery']['bgp'] = false;
$config['discovery_modules']['discovery-arp'] = false;
$config['discovery_modules']['arp-table'] = true;
$config['discovery_modules']['fdb-table'] = true;
$config['nets'] = %s;
$config['update'] = 0;
$config['icmp_check'] = false;
$config['discovery_by_ip'] = true;
""" % j(allow)
    dump(lc / "90-pilot.php", cfg, 0o640, (1000, 1000))
    dump(
        root / "redis/redis.conf",
        'bind 127.0.0.1\nprotected-mode yes\nport 6379\nsave ""\nappendonly no\nrequirepass '
        + c["redis"]
        + "\n",
        0o640,
        (999, 999),
    )
    print("本机私有配置已就绪，已存在的文件仅复用。")


if __name__ == "__main__":
    main()
