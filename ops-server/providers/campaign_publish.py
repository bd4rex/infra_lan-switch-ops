#!/usr/bin/env python3
"""Collect batch health and export completed source groups without further network polling."""

from pathlib import Path
import argparse
import os, subprocess, time
from sample import ROOT, STATE, DASH, load, now, save


def current_metrics():
    data = load(DASH / "data/latest.json")
    mem = dict(v.split(":", 1) for v in Path("/proc/meminfo").read_text().splitlines())
    return dict(
        at=now(),
        load1=os.getloadavg()[0],
        memAvailableKiB=int(mem["MemAvailable"].split()[0]),
        baselineAt=data["ts"],
        baselineElapsed=data.get("elapsed"),
        baselineResponses=data.get("counts", {}).get("online"),
    )


def export_batch(campaign, keys, final):
    args=["python3","-B",str(ROOT/"bin/export_evidence.py"),"--campaign",campaign]
    if final:
        args.append("--finalize")
    args.extend(["--refresh",*keys] if keys else ["--cached"])
    for attempt in range(3):
        try:
            res=subprocess.run(args,capture_output=True,text=True,timeout=420)
            if res.returncode==0:
                if final:
                    from campaign_receipt import sealed
                    folder=STATE/"campaigns"/campaign
                    sealed(folder,load(folder/"progress.json"))
                return
        except subprocess.TimeoutExpired:
            pass
        if attempt<2:
            time.sleep(5*(attempt+1))
    raise RuntimeError("observer export failed after 3 attempts; campaign remains unarchived")


def run(campaign):
    folder = STATE / "campaigns" / campaign
    progress_path = folder / "progress.json"
    initial = load(progress_path, {})
    last = {
        k
        for k, d in initial.get("devices", {}).items()
        if initial.get("recoveryKeys") and k not in initial["recoveryKeys"]
    }
    last_export = 0
    health = load(folder / "load-samples.json", [])
    while True:
        if not (folder / "progress.json").exists():
            time.sleep(2)
            continue
        progress = load(folder / "progress.json")
        health.append(current_metrics())
        save(folder / "load-samples.json", health)
        complete = {
            k
            for k, d in progress["devices"].items()
            if len(d["sources"]) == 2
            and all(
                v["status"] in ("ok", "failed", "timeout", "partial", "unsupported")
                for v in d["sources"].values()
            )
        }
        if (
            len(complete - last) >= 10
            or (complete - last and time.monotonic() - last_export > 300)
            or progress["state"] == "complete"
        ):
            keys = sorted(complete - last)
            final = progress["state"]=="complete"
            if keys or final:
                export_batch(campaign, keys, final)
                last=complete
                last_export=time.monotonic()
        if progress["state"] == "complete":
            return
        time.sleep(30)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--campaign", required=True)
    args = parser.parse_args()
    if not args.campaign.replace("-", "").isalnum():
        raise ValueError("invalid campaign")
    run(args.campaign)
