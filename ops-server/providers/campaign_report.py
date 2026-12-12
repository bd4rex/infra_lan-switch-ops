#!/usr/bin/env python3
"""Compare the completed all-device observation with the saved four-source snapshot."""

from collections import Counter
import argparse
from datetime import datetime
import fcntl
import hashlib
import pwd
import json
import sqlite3
from sample import STATE, DASH, load, save, now


def baseline_checks(folder, progress):
    manifest = load(folder / "manifest.json")
    hashes = {
        n: hashlib.sha256((DASH / "collector" / n).read_bytes()).hexdigest()
        for n in manifest["baselineHashes"]
    }
    import subprocess

    cron = hashlib.sha256(
        subprocess.check_output(
            [
                "crontab",
                "-u",
                pwd.getpwuid((DASH / "collector/targets.json").stat().st_uid).pw_name,
                "-l",
            ]
        )
    ).hexdigest()
    if hashes != manifest["baselineHashes"] or cron != manifest["cronHash"]:
        raise ValueError("baseline deployment differs from start")
    con = sqlite3.connect((DASH / "data/ops.db").as_uri() + "?mode=ro", uri=True)
    try:
        rows = con.execute(
            "SELECT ts,online,total,p FROM snapshots WHERE ts>=? AND ts<=? ORDER BY ts",
            (progress["startedAt"], progress["finishedAt"]),
        ).fetchall()
    finally:
        con.close()
    elapsed = []
    for ts, online, total, p in rows:
        if (DASH / "data" / p).is_file():
            snapshot = load(DASH / "data" / p)
            elapsed.append(snapshot.get("elapsed"))
    return dict(
        samples=len(rows),
        times=[r[0] for r in rows],
        responses=[r[1] for r in rows],
        targets=[r[2] for r in rows],
        minSeconds=min((v for v in elapsed if v is not None), default=None),
        maxSeconds=max((v for v in elapsed if v is not None), default=None),
        filesMatch=True,
        cronMatches=True,
    )


def publish_archive(folder, report, summary, detail):
    """Republish a completed snapshot without reading or changing the live view."""
    packed = json.dumps(detail, ensure_ascii=False, separators=(",", ":")).encode()
    filename = "candidates-" + hashlib.sha256(packed).hexdigest()[:20] + ".json"
    path = "data/relations/providers/" + filename
    if summary["detailPath"] != path or len(detail["records"]) != report["after"]:
        raise ValueError("saved campaign detail does not match its summary")
    with (STATE / "export.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Protect before publishing, including when the live exporter has already pruned this file.
        save(STATE / "protected-snapshots.json", [filename])
        save(DASH / path, detail, 0o644)
        report = dict(
            report, detailPath=path, summaryPath="data/relations/campaign-summary.json"
        )
        save(DASH / report["summaryPath"], dict(summary, campaignReport=report), 0o644)
        save(folder / "result.json", report)
        state = load(DASH / "data/relations/provider-batch.json", {})
        if state.get("id") == report["id"]:
            state["report"] = report
            save(DASH / "data/relations/provider-batch.json", state, 0o644)
    return report


def build(campaign, publish_saved=False):
    folder = STATE / "campaigns" / campaign
    if publish_saved or (folder / "result.json").exists():
        report = publish_archive(
            folder,
            load(folder / "result.json"),
            load(folder / "final-summary.json"),
            load(folder / "final-records.json"),
        )
        print(json.dumps({"id": campaign, "archived": report["after"]}))
        return
    progress = load(folder / "progress.json")
    if progress["state"] != "complete" or progress["completed"] != len(
        progress["targetKeys"]
    ):
        raise ValueError("campaign not yet complete")
    from campaign_receipt import sealed
    summary,detail,private=sealed(folder,progress)
    if progress["id"]!=campaign:
        raise ValueError("campaign identity mismatch")
    before = load(folder / "before-summary.json")
    old = load(folder / "before-records.json")
    prev = {r["id"]: r for r in old["records"]}
    current = {r["id"]: r for r in detail["records"]}
    if len(summary["devices"]) != len(progress["targetKeys"]):
        raise ValueError("summary has wrong scope")
    added = set(current) - set(prev)
    absent = set(prev) - set(current)
    past_private = load(folder / "candidate-map.json")["items"]
    identities = {(d["scope"], d["mac"]) for d in private.values()}
    oldids = {(d["scope"], d["mac"]) for d in past_private.values()}
    unique = [
        r for r in current.values() if r.get("locationStatus") == "唯一接入口线索"
    ]
    multiple = [
        r for r in current.values() if r.get("locationStatus") == "多处接入口线索"
    ]
    candidates = [
        r for r in current.values() if any(z.get("accessHint") for z in r["locations"])
    ]
    bysource = {
        p: Counter(
            d["sources"].get(p, {}).get("status", "unattempted")
            for d in progress["devices"].values()
        )
        for p in ("netdisco", "librenms")
    }
    unique_ifs = {(private[r["id"]]["scope"], private[r["id"]]["mac"]) for r in unique}
    report = dict(
        id=campaign,
        generatedAt=now(),
        start=progress["startedAt"],
        end=progress["finishedAt"],
        snapshot=summary["generatedAt"],
        deviceCoverage=progress["completed"],
        expected=len(progress["targetKeys"]),
        sources={p: dict(v) for p, v in bysource.items()},
        beforeAt=before["generatedAt"],
        before=len(prev),
        priorAccess=sum(
            any(z.get("accessHint") for z in r.get("locations", []))
            for r in prev.values()
        ),
        after=len(current),
        added=len(added),
        absent=len(absent),
        retained=len(current.keys() & prev.keys()),
        uniqueInterfaces=len(identities),
        newInterfaces=len(identities - oldids),
        priorInterfaces=len(oldids),
        uniquePorts=len(unique),
        uniquePortInterfaces=len(unique_ifs),
        newInterfacesWithUniquePort=len(unique_ifs - oldids),
        addedWithUniquePort=sum(r["id"] in added for r in unique),
        ambiguousPorts=len(multiple),
        sharedDirections=sum(
            any("共享" in loc.get("direction", "") for loc in r["locations"])
            for r in current.values()
        ),
        transitOnly=sum(
            bool(r["locations"])
            and all(loc.get("direction") == "互联或聚合方向" for loc in r["locations"])
            for r in current.values()
        ),
        anyAccess=len(candidates),
        registered=summary["counts"]["registeredIds"],
        baseline=baseline_checks(folder, progress),
        resultMeaning="终端标识按管理域与MAC统计；地址记录另含VLAN。端口线索以同域VLAN、地址、两来源时间和互联排除条件为依据。",
    )
    health = load(folder / "load-samples.json", [])
    intervals = [
        (datetime.fromisoformat(b) - datetime.fromisoformat(a)).total_seconds()
        for a, b in zip(report["baseline"]["times"], report["baseline"]["times"][1:])
    ]
    report["baseline"]["maxIntervalSeconds"] = max(intervals, default=None)
    report["load"] = dict(
        observations=len(health),
        max1m=max((v["load1"] for v in health), default=None),
        minAvailableMiB=round(
            min((v["memAvailableKiB"] for v in health), default=0) / 1024
        ),
    )
    original = load(folder / "before-recovery-progress.json", {})
    report["successfulAtLeastOnce"] = {
        p: sum(
            progress["devices"][k]["sources"].get(p, {}).get("status") == "ok"
            or original.get("devices", {})
            .get(k, {})
            .get("sources", {})
            .get(p, {})
            .get("status")
            == "ok"
            for k in progress["targetKeys"]
        )
        for p in ("netdisco", "librenms")
    }
    report["recoveryDevices"] = len(progress.get("recoveryKeys", []))
    report["inventory"] = load(folder / "inventory-summary.json", {})
    save(folder / "final-summary.json", summary)
    save(folder / "final-records.json", detail)
    save(folder / "final-candidate-map.json", {"items": private})
    save(folder / "new-records.json", {"records": [current[i] for i in sorted(added)]})
    report = publish_archive(folder, report, summary, detail)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--campaign", required=True)
    p.add_argument(
        "--publish-saved", action="store_true", help="只重新发布已保存的本轮归档"
    )
    args = p.parse_args()
    if not args.campaign.replace("-", "").isalnum():
        raise ValueError("invalid campaign")
    build(args.campaign, args.publish_saved)
