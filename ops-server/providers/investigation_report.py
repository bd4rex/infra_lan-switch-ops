"""Publish a follow-up from bounded read-only evidence, preserving the original campaign."""

import argparse
from collections import Counter
import hashlib
import pwd
import re
import sqlite3
import subprocess

from adapters import port_key
from merge_evidence import public_label
from sample import DASH, SITE, STATE, load, save, now

REASONS = {
    "already_unique": "原轮次已有唯一有线接入口",
    "interconnect_only": "只见互联或聚合方向",
    "shared_port": "共享口或控制器射频",
    "role_not_access": "控制器等非接入层记录",
    "single_access_missing_time_or_source": "接入侧来源或时间待对齐",
    "scope_uncertain": "管理域或 VLAN 待核",
}


def build(case, campaign):
    folder = STATE / "investigations" / case
    frozen = STATE / "campaigns" / campaign
    initial = load(folder / "initial-new-identities.json")
    seeds = {s["key"]: s for s in load(SITE / "targets.json")}
    secret = (SITE / "alias.key").read_bytes()
    public = {
        i["id"]: dict(
            id=i["id"],
            originalReason=REASONS[i["reason"]],
            evidence=[],
            missing="缺少同一窗口的下游接入证据；保留原转发方向。",
        )
        for i in initial["items"]
    }
    by_id = {i["id"]: i for i in initial["items"]}
    categories = Counter(i["reason"] for i in initial["items"])
    located = {k: set() for k in ("wiredSingle", "shared", "wireless", "networkNeighbor")}

    def add(ident, kind, location, at, method, fresh=True):
        if ident not in public:
            return
        public[ident]["evidence"].append(
            dict(kind=kind, location=location, at=at, method=method, fresh=fresh)
        )
        if fresh:
            located[kind].add(ident)

    for seed, snapshot in load(folder / "port-occupancy.json").items():
        if any(q != "complete" for q in snapshot["qualities"]):
            continue
        for row in snapshot["matches"]:
            ident = row["id"]
            directions = {
                l["direction"]
                for r in by_id[ident]["records"]
                for l in r["locations"]
                if l["seed"] == seed and port_key(l["port"]) == port_key(row["port"])
            }
            if not directions & {"接入层单地址方向", "共享学习方向"}:
                continue
            kind = "wiredSingle" if row["portMacCount"] == 1 else "shared"
            add(
                ident,
                kind,
                snapshot["display"]
                + " / "
                + row["port"]
                + "（同口 "
                + str(row["portMacCount"])
                + " 个 MAC）",
                snapshot["at"],
                "SNMP 动态转发表、桥端口到 ifIndex 映射及接口名",
            )
            public[ident]["missing"] = (
                "物理直连仍需独立证据。"
                if kind == "wiredSingle"
                else "共享口已定位，下游具体设备与布线待确认。"
            )

    for row in load(folder / "current-wireless.json")["items"]:
        fresh = bool(row.get("at") and row["at"] >= initial["at"])
        add(
            row["id"],
            "wireless",
            "AP "
            + (public_label(secret, row.get("accessPoint")) or "待解析")
            + (" / 射频 " + row["radio"] if row.get("radio") else ""),
            row["at"],
            "Aruba 用户表，经 Netdisco 的无线接口元数据映射"
            + ("" if fresh else "（保留的旧关联）"),
            fresh,
        )
        public[row["id"]]["missing"] = (
            "无线关联与 AP 的有线接入是两层关系，未据此确认终端有线直连。"
            if fresh
            else "旧无线关联已解释，本轮尚未重新见到该关联。"
        )

    for row in load(folder / "lldp-identity-matches.json")["items"]:
        add(
            row["id"],
            "networkNeighbor",
            row["display"]
            + " / "
            + row["port"]
            + " → "
            + (public_label(secret, row.get("remoteName")) or "邻居设备"),
            row["at"],
            "LLDP 机箱标识精确匹配；单向邻居回执",
        )
        public[row["id"]]["missing"] = "对端身份与反向邻居仍待补证；此项属于网络设备邻居。"

    plan = load(folder / "trace-plan.json")["items"]
    cli = load(folder / "cli-evidence.json")
    matched = load(folder / "cli-matched-identifiers.json")["items"]
    cli_seen = {(r["seed"], r["id"]) for r in matched}
    absent = set()
    for device in cli:
        if device["status"] != "ok":
            continue
        queried = {
            int(cmd.rsplit(" ", 1)[-1])
            for cmd in device["outputs"]
            if cmd.startswith("display mac-address vlan ")
        }
        for task in plan.get(device["seed"], []):
            if task["vlan"] in queried and (device["seed"], task["id"]) not in cli_seen:
                absent.add(task["id"])
                if not public[task["id"]]["evidence"]:
                    public[task["id"]]["missing"] = (
                        "指定下游的该 VLAN 在本轮 CLI 核查时未返回此 MAC；不能据此判离线。"
                    )

    jobs = load(STATE / "jobs.json")
    repairs = []
    repair_keys = load(folder / "profile-recovery.json")
    for key in repair_keys:
        sources = {
            p: dict(
                status=jobs[key][p]["status"],
                scope=jobs[key][p].get("collectionScope"),
                at=jobs[key][p]["finished"],
                omissions=jobs[key][p].get("omissions", []),
            )
            for p in ("netdisco", "librenms")
        }
        repairs.append(dict(display=seeds[key]["display"], sources=sources))
    if not all(
        v["status"] == "ok" and v["scope"] == "interfaces-fdb"
        for r in repairs
        for v in r["sources"].values()
    ):
        raise ValueError("scoped source recovery is not yet verified")

    manifest = load(frozen / "manifest.json")
    unchanged = all(
        hashlib.sha256((DASH / "collector" / n).read_bytes()).hexdigest() == h
        for n, h in manifest["baselineHashes"].items()
    )
    owner = pwd.getpwuid((DASH / "collector/targets.json").stat().st_uid).pw_name
    cron_ok = (
        hashlib.sha256(subprocess.check_output(["crontab", "-u", owner, "-l"])).hexdigest()
        == manifest["cronHash"]
    )
    with sqlite3.connect((DASH / "data/ops.db").as_uri() + "?mode=ro", uri=True) as db:
        baseline = db.execute(
            "SELECT ts,online,total,p FROM snapshots WHERE ts>=? ORDER BY ts",
            (initial["at"],),
        ).fetchall()
    elapsed = [load(DASH / "data" / r[3]).get("elapsed") for r in baseline]
    durations = [v for v in elapsed if v is not None]
    expected = len(load(DASH / "collector/targets.json"))
    counts = {k: len(v) for k, v in located.items()}
    counts.update(
        total=len(public),
        located=len(set().union(*located.values())),
        queriedDownstreamAbsent=len(absent),
    )
    counts["unresolved"] = counts["total"] - counts["located"]
    vlan_sizes = []
    for device in cli:
        if device["seed"] not in repair_keys:
            continue
        output = device["outputs"].get("display vlan", "")
        match = re.search(r"Total\s+(\d+)\s+VLAN", output) or re.search(
            r"Total\s+VLANs:\s*(\d+)", output
        )
        if match:
            vlan_sizes.append(dict(display=device["display"], vlans=int(match[1])))
    report = dict(
        schema=1,
        id=case,
        campaign=campaign,
        generatedAt=now(),
        counts=counts,
        originalCategories=dict(categories),
        repairs=repairs,
        vlanSamples=vlan_sizes,
        baseline=dict(
            samples=len(baseline),
            allResponded=bool(baseline) and all(r[1] == r[2] == expected for r in baseline),
            filesMatch=unchanged,
            cronMatches=cron_ok,
            minSeconds=min(durations, default=None),
            maxSeconds=max(durations, default=None),
        ),
        summary=f"原轮次的 {len(public)} 个新增 MAC 标识中，本轮补充取得 {counts['located']} 个标识的接入位置或邻居证据：有线单地址 {counts['wiredSingle']}、共享口 {counts['shared']}、无线 AP {counts['wireless']}、网络邻居 {counts['networkNeighbor']}。",
        scope=f"原轮次 {categories['already_unique']} 个唯一有线接入口的统计保留。下列证据分别带时间；共享口、无线关联和单向 LLDP 不计作终端物理直连。",
        findings=[
            "原始原因："
            + "；".join(REASONS[k] + " " + str(v) for k, v in categories.items())
            + "。",
            f"{len(repairs)} 台原超时来源已按接口与 MAC 范围完成两平台取数；完整 VLAN 成员关系明确保留为缺项。",
            "超时阶段为完整 VLAN 采集。只读回显样本："
            + "；".join(v["display"] + "：" + str(v["vlans"]) + " 个 VLAN" for v in vlan_sizes)
            + "。",
            f"{len(absent)} 个标识在证据指向的下游 VLAN 上，复核时没有获得 CLI 对应行；保留历史位置，不判定离线。",
            f"原基础巡检程序及计划任务未变；复核期间 {len(baseline)} 轮均为 {expected}/{expected} 应答，耗时 {min(durations, default=0)}–{max(durations, default=0)} 秒。",
        ],
        items=sorted(
            public.values(),
            key=lambda x: (not bool(x["evidence"]), x["originalReason"], x["id"]),
        ),
    )
    if not unchanged or not cron_ok or not report["baseline"]["allResponded"]:
        raise ValueError("baseline acceptance failed")
    save(folder / "report.json", report)
    save(DASH / "data/relations/provider-investigation.json", report, 0o644)
    print(dict(counts=counts, baseline=report["baseline"], repaired=len(repairs)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", required=True)
    parser.add_argument("--campaign", required=True)
    args = parser.parse_args()
    if not all(v.replace("-", "").isalnum() for v in (args.case, args.campaign)):
        raise ValueError("invalid evidence identifier")
    build(args.case, args.campaign)
