#!/usr/bin/env python3
"""Publish only normalized, non-identifying evidence from local, read-only platform APIs."""

import fcntl
import argparse
import hashlib
import json
import os
import secrets
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from adapters import EvidenceError, LocalAPI, librenms, netdisco
from merge_evidence import PLATFORMS, aggregate
from endpoint_search import build_index
from sample import DASH, SITE, STATE, load, now, save

OUT = DASH / "data/relations"


def local_key():
    path = SITE / "alias.key"
    try:
        with os.fdopen(
            os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb"
        ) as f:
            f.write(secrets.token_bytes(32))
    except FileExistsError:
        pass
    key = path.read_bytes()
    if len(key) != 32:
        raise ValueError("invalid site identity key")
    return key


def history(records):
    con = sqlite3.connect(STATE / "candidate-history.sqlite3")
    try:
        with con:
            con.execute(
                "CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY,first TEXT NOT NULL,last TEXT NOT NULL)"
            )
            con.executemany(
                "INSERT INTO history(id,first,last) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET first=min(first,excluded.first),last=max(last,excluded.last)",
                (
                    (r["id"], r.get("first") or r["last"], r["last"])
                    for r in records
                    if r.get("last")
                ),
            )
        times = dict(
            (i, (f, l)) for i, f, l in con.execute("SELECT id,first,last FROM history")
        )
        for r in records:
            if r["id"] in times:
                r["first"], r["last"] = times[r["id"]]
    finally:
        con.close()


def run(cached=False, refresh_keys=None, campaign=None, finalize=False):
    STATE.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (STATE / "export.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit(75)
        seeds = load(SITE / "targets.json")
        current = {r["ip"] for r in load(DASH / "collector/targets.json")}
        if not seeds or any(s["ip"] not in current for s in seeds):
            raise ValueError("invalid registered input")
        previous = load(STATE / "normalized.json", {})
        jobs = load(STATE / "jobs.json", {})
        at = now()
        gateways = {s["ip"] for s in seeds if s["key"] == "core"}

        def fetch(item):
            seed, provider = item
            k = seed["key"]
            event = jobs.get(k, {}).get(provider, {})
            cached_result = previous.get(k, {}).get(provider, {})
            try:
                if cached or (refresh_keys is not None and k not in refresh_keys):
                    result = dict(cached_result)
                    return k, provider, result
                if provider == "netdisco":
                    token = load(SITE / "net-api.json")["token"]
                    result = netdisco(LocalAPI(15000, token), seed, gateways)
                else:
                    token = load(SITE / "libre-api.json")["token"]
                    result = librenms(LocalAPI(18084, token), seed, gateways)
                result.update(apiAt=at, apiIssue=None)
            except (EvidenceError, OSError, TypeError, KeyError, ValueError) as ex:
                result = dict(cached_result)
                result["apiIssue"] = (
                    str(ex)
                    if isinstance(ex, EvidenceError)
                    else "本机来源配置或数据不可用"
                )
            status = event.get("status", "unverified")
            if (
                status == "running"
                and event.get("at")
                and (
                    datetime.now().astimezone() - datetime.fromisoformat(event["at"])
                ).total_seconds()
                > 300
            ):
                status = "timeout"
            result.update(
                attemptAt=at,
                pollStatus=status,
                pollAt=event.get("finished") or event.get("at"),
                lastSuccessAt=event.get("lastSuccessAt"),
                collectionScope=event.get("collectionScope", "full"),
                omissions=event.get("omissions", []),
            )
            return k, provider, result

        cache = {}
        with ThreadPoolExecutor(max_workers=2) as pool:
            for k, p, v in pool.map(fetch, [(s, p) for s in seeds for p in PLATFORMS]):
                cache.setdefault(k, {})[p] = v
        native = load(OUT / "other-devices.json")
        native_state = load(DASH / "relations/state/observations.json")
        devices, records, lookup, linked, counts = aggregate(
            seeds, cache, native, native_state, local_key(), as_of=at
        )
        history(records)
        packed = json.dumps(
            dict(schema=1, records=records), ensure_ascii=False, separators=(",", ":")
        ).encode()
        signature = hashlib.sha256(packed).hexdigest()[:20]
        folder = OUT / "providers"
        folder.mkdir(parents=True, mode=0o755, exist_ok=True)
        folder.chmod(0o755)
        detail = folder / ("candidates-" + signature + ".json")
        if not detail.exists():
            save(detail, dict(schema=1, records=records), 0o644)
        summary = {
            "schema": 1,
            "generatedAt": at,
            "snapshotAt": native.get("observedAt"),
            "devices": devices,
            "counts": counts,
            "detailPath": "data/relations/providers/" + detail.name,
            "registered": linked,
            "versions": load(SITE / "versions.json", {}),
            "lastCycle": load(STATE / "last-cycle.json", {}),
            "schedule": "本轮扩展至登记全网；既有巡检优先，常规轮转按单独清单",
            "campaign": load(OUT / "provider-batch.json", {}),
        }
        if campaign:
            from campaign_receipt import verify_window, freeze
            folder=STATE/"campaigns"/campaign
            progress=load(folder/"progress.json")
            if progress["id"]!=campaign:
                raise ValueError("campaign ID mismatch")
            verify_window(progress,summary,refresh_keys)
            if finalize:
                freeze(folder,progress,summary,dict(schema=1,records=records),lookup)
        save(STATE / "normalized.json", cache)
        save(STATE / "candidate-map.json", dict(generatedAt=at, items=lookup,detailPath=summary['detailPath']))
        # Use the existing site opt-in. Readers also check the generation and signature.
        if (OUT / "endpoint-search.json").is_file():
            index=build_index(lookup,at)
            save(OUT/"endpoint-search.json",dict(index,detailPath=summary['detailPath']),0o644)
        save(OUT / "provider-evidence.json", summary, 0o644)
        # The summary references a completed immutable file. Retain recent versions for readers mid-request.
        protected = set(load(STATE / "protected-snapshots.json", []))
        for f in sorted(
            folder.glob("candidates-*.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )[4:]:
            if (
                f != detail
                and f.name not in protected
                and f.parent == folder
                and len(f.stem) == 31
            ):
                f.unlink(missing_ok=True)
        print(
            json.dumps(
                {"sources": len(seeds), "counts": counts, "snapshot": signature},
                ensure_ascii=False,
            )
        )


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cached", action="store_true", help="只重新汇总已取得的 API 缓存"
    )
    parser.add_argument(
        "--refresh", nargs="*", help="只刷新给定登记键，其他来源保留缓存"
    )
    parser.add_argument(
        "--latest", action="store_true", help="只刷新最近常规轮转的一台来源"
    )
    parser.add_argument("--campaign")
    parser.add_argument("--finalize",action="store_true")
    args = parser.parse_args()
    if (args.finalize and not args.campaign) or (args.campaign and not args.campaign.replace("-","").isalnum()):
        parser.error("invalid campaign")
    keys = set(args.refresh) if args.refresh is not None else None
    if args.latest:
        cycle=load(STATE / "last-cycle.json", {})
        key=cycle.get("seed")
        if not key or not cycle.get("at") or not 0<=(datetime.now().astimezone()-datetime.fromisoformat(cycle["at"])).total_seconds()<90:
            print("No fresh sample from this window; retained previous export")
            raise SystemExit(0)
        keys={key}
    run(args.cached, keys, args.campaign, args.finalize)
