#!/usr/bin/env python3
"""One resumable pass over the enrolled device list, yielding to existing campus collectors."""

from concurrent.futures import ThreadPoolExecutor, as_completed
import argparse
import fcntl
import json
import os
from pathlib import Path
import threading
import time

from adapters import EvidenceError, LocalAPI, timestamp
from collection_profile import command as nd_command, receipt as nd_receipt
from collection_profile import libre_modules
from sample import DASH, SITE, STATE, ADD_PHP, budget, execute, load, now, save

PROGRESS = DASH / "data/relations/provider-batch.json"
IO_LOCK = threading.Lock()


def resources_available():
    fields = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
    free_kib = int(fields["MemAvailable"].split()[0])
    return free_kib >= 1_250_000 and os.getloadavg()[0] < 3.0


def allowed():
    return int(budget()) if resources_available() else 0


def native_metric(seed, field):
    token = load(SITE / "net-api.json")["token"]
    try:
        data = LocalAPI(15000, token).get("/api/v1/object/device/" + seed["ip"])
        return timestamp(data.get(field))
    except EvidenceError:
        return None


def observe(queue, secret, seed, platform, campaign_start, retry=False):
    start = now()
    ip = seed["ip"]
    previous = queue.get(seed["key"], {}).get(platform, {})
    result = dict(at=start, status="running", steps=[], lastSuccessAt=previous.get("lastSuccessAt"))
    result.update(nd_receipt(seed, provider=platform))

    def commit():
        with IO_LOCK:
            queue.setdefault(seed["key"], {})[platform] = result
            save(STATE / "jobs.json", queue)

    commit()
    operations = []
    first_nd = False
    if platform == "netdisco":
        first_nd = native_metric(seed, "last_discover") is None
        operations = [("discover", "last_discover"), ("macsuck", "last_macsuck")]
        if seed["key"] == "core":
            operations.append(("arpnip", "last_arpnip"))
    else:
        operations = [("enroll", None), ("discover", None)]
    step_limit = 130 if retry else 70
    deadline = time.monotonic() + min(165, allowed())
    for operation, metric in operations:
        remaining = int(min(step_limit, allowed(), deadline - time.monotonic()))
        if remaining < 12:
            result["steps"].append(dict(step=operation, status="deferred", at=now()))
            break
        if platform == "netdisco":
            remaining = int(min(step_limit, allowed(), deadline - time.monotonic()))
            if remaining < 12:
                value = dict(step=operation, status="deferred", at=now())
            elif (
                operation != "discover"
                and (seen := native_metric(seed, metric))
                and seen >= campaign_start
            ):
                value = dict(step=operation, status="ok", at=now(), finished=now(), nativeWorker=True)
            elif first_nd and operation != "discover":
                expiry = time.monotonic() + min(remaining, 38)
                seen = None
                while time.monotonic() < expiry and allowed() >= 8:
                    seen = native_metric(seed, metric)
                    if seen and seen >= campaign_start:
                        break
                    time.sleep(2)
                value = dict(
                    step=operation,
                    status="ok" if seen and seen >= campaign_start else "deferred",
                    at=now(),
                    finished=now(),
                    nativeWorker=True,
                )
            else:
                value = execute(
                    operation,
                    "opsobs-nd-backend",
                    nd_command(seed, operation),
                    remaining,
                    [seed],
                    secret,
                    "netdisco",
                )
        else:
            if operation == "enroll":
                args = ["php", "-r", ADD_PHP]
                payload = json.dumps({"ip": ip, "ro": secret})
            else:
                args = ["/opt/librenms/lnms", "device:discover", ip, "--no-ansi", "--no-interaction"]
                for mod in libre_modules(seed):
                    args += ["-m", mod]
                payload = None
            value = execute(
                operation, "opsobs-ln-app", args, remaining, [seed], secret, "librenms", payload
            )
        result["steps"].append(value)
        commit()
        if value["status"] != "ok":
            break
    result["status"] = (
        "ok"
        if len(result["steps"]) == len(operations) and all(r["status"] == "ok" for r in result["steps"])
        else result["steps"][-1]["status"]
    )
    result["finished"] = now()
    if result["status"] == "ok":
        result["lastSuccessAt"] = result["finished"]
    commit()
    return result


def initial_state(seeds, campaign):
    path = STATE / "campaigns" / campaign / "progress.json"
    if path.exists():
        record = load(path)
        if record["targetKeys"] != [s["key"] for s in seeds]:
            raise ValueError("enrollment changed during campaign")
        return record
    return dict(
        id=campaign,
        startedAt=now(),
        state="running",
        targetKeys=[s["key"] for s in seeds],
        devices={
            s["key"]: dict(display=s["display"], nativeId=s["managedId"], sources={}) for s in seeds
        },
        completed=0,
        attempts=0,
        waitSeconds=0,
        batches=0,
    )


def public_progress(record):
    devices = list(record["devices"].values())
    return dict(
        schema=1,
        id=record["id"],
        startedAt=record["startedAt"],
        updatedAt=now(),
        finishedAt=record.get("finishedAt"),
        state=record["state"],
        total=len(devices),
        completed=record["completed"],
        attempts=record["attempts"],
        batches=record["batches"],
        waitSeconds=round(record["waitSeconds"]),
        concurrency=record.get("concurrency", 2),
        sourcesOK=sum(v.get("status") == "ok" for d in devices for v in d["sources"].values()),
        devices=devices,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--campaign", required=True)
    parser.add_argument("--workers", type=int, choices=(1, 2, 3, 4), default=2)
    arg = parser.parse_args()
    if not arg.campaign.replace("-", "").isalnum():
        raise ValueError("invalid campaign id")
    seeds = load(SITE / "targets.json")
    registered = {d["ip"] for d in load(DASH / "collector/targets.json")}
    if len(seeds) != len(registered) or {d["ip"] for d in seeds} != registered:
        raise ValueError("campaign must exactly match the baseline enrollment")
    folder = STATE / "campaigns" / arg.campaign
    folder.mkdir(parents=True, exist_ok=True)
    with (STATE / "poll.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("another observer round is active")
        record = initial_state(seeds, arg.campaign)
        record["concurrency"] = arg.workers
        queue = load(STATE / "jobs.json", {})
        credential = (DASH / "relations/site/.snmp-community").read_text().rstrip("\r\n")

        def flush():
            record["completed"] = sum(
                len(d["sources"]) == 2
                and all(
                    s["status"] in ("ok", "failed", "timeout", "partial", "unsupported")
                    for s in d["sources"].values()
                )
                for d in record["devices"].values()
            )
            save(folder / "progress.json", record)
            save(PROGRESS, public_progress(record), 0o644)

        def do_one(seed):
            key = seed["key"]
            for platform in ("netdisco", "librenms"):
                old = record["devices"][key]["sources"].get(platform, {})
                if old.get("status") in ("ok", "failed", "timeout", "partial", "unsupported"):
                    continue
                if allowed() < (145 if old.get("attempts", 0) else 30):
                    return
                attempts = old.get("attempts", 0)
                value = observe(
                    queue, credential, seed, platform, record["startedAt"], retry=attempts > 0
                )
                state = value["status"]
                # A yield is retried later; actual failures get one further permitted attempt.
                trials = attempts + (state not in ("deferred",))
                if state in ("failed", "timeout") and trials < 2:
                    state = "retry"
                with IO_LOCK:
                    record["devices"][key]["sources"][platform] = dict(
                        status=state,
                        attempts=trials,
                        observedAt=value.get("lastSuccessAt"),
                        attemptedAt=value["at"],
                        finishedAt=value.get("finished"),
                    )
                    record["attempts"] += 1
                    flush()
                print(seed["display"], platform, state, flush=True)
                time.sleep(1)

        flush()
        with ThreadPoolExecutor(max_workers=arg.workers) as pool:
            while record["completed"] < len(seeds):
                if allowed() < 65:
                    record["state"] = "waiting"
                    started = time.monotonic()
                    time.sleep(4)
                    record["waitSeconds"] += time.monotonic() - started
                    flush()
                    continue
                record["state"] = "running"
                ready = [
                    s
                    for s in seeds
                    if len(record["devices"][s["key"]]["sources"]) < 2
                    or any(
                        v["status"] in ("retry", "deferred", "running")
                        for v in record["devices"][s["key"]]["sources"].values()
                    )
                ]
                if not ready:
                    break

                # Finish the partner read first so a window yield does not create a long time gap.
                def priority(seed):
                    values = list(record["devices"][seed["key"]]["sources"].values())
                    if any(v["status"] == "ok" for v in values):
                        return (0, 0)
                    retry = any(v["status"] == "retry" for v in values)
                    return (2 if retry else 1, sum(v.get("attempts", 0) for v in values))

                ready.sort(key=priority)
                current_budget = allowed()
                ready = [
                    seed
                    for seed in ready
                    if any(
                        value.get("status") not in ("ok", "failed", "timeout", "partial", "unsupported")
                        and current_budget >= (145 if value.get("attempts", 0) else 30)
                        for value in (
                            record["devices"][seed["key"]]["sources"].get(p, {})
                            for p in ("netdisco", "librenms")
                        )
                    )
                ]
                if not ready:
                    record["state"] = "waiting"
                    time.sleep(4)
                    record["waitSeconds"] += 4
                    flush()
                    continue
                record["batches"] += 1
                flush()
                with (DASH/'relations/collection.lock').open('rb') as slot:
                    try:
                        fcntl.flock(slot,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    except BlockingIOError:
                        time.sleep(3)
                        continue
                    jobs = [pool.submit(do_one, s) for s in ready[: arg.workers]]
                    for f in as_completed(jobs):
                        f.result()
                flush()
                time.sleep(2)
        record["state"] = "complete"
        record["finishedAt"] = now()
        flush()
        save(
            STATE / "last-cycle.json",
            dict(
                at=now(),
                status="ok"
                if all(
                    v["status"] == "ok"
                    for d in record["devices"].values()
                    for v in d["sources"].values()
                )
                else "partial",
                campaign=arg.campaign,
            ),
        )
        print("90-device observation pass finished", record["completed"], flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    main()
