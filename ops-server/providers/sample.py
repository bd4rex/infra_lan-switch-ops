#!/usr/bin/env python3
"""Refresh a fixed, registered sample on local, read-only Netdisco/LibreNMS observers."""

import argparse
import fcntl
import ipaddress
import json
import os
import re
import subprocess
import tempfile
import time
from datetime import datetime
from pathlib import Path

from adapters import EvidenceError, LocalAPI, timestamp
from collection_profile import command as nd_command, receipt as nd_receipt
from collection_profile import libre_modules

ROOT = Path("/var/lib/ops-observers")
SITE = ROOT / "site"
STATE = ROOT / "state"
DASH = Path("/srv/ops-dashboard")


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def load(p, default=None):
    if not p.is_file() and default is not None:
        return default
    return json.loads(p.read_text(encoding="utf-8-sig"))


def save(p, v, mode=0o600):
    p.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=p.parent, delete=False) as f:
        dest = Path(f.name)
        json.dump(v, f, ensure_ascii=False, separators=(",", ":"))
    try:
        os.chmod(dest, mode)
        os.replace(dest, p)
    finally:
        dest.unlink(missing_ok=True)


def locked(path):
    if not path.exists():
        return False
    st = path.stat()
    wanted = (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
    for line in Path("/proc/locks").read_text().splitlines():
        a = line.split()
        if len(a) > 5 and a[1] == "FLOCK":
            v = a[5].split(":")
            if len(v) == 3 and (int(v[0], 16), int(v[1], 16), int(v[2])) == wanted:
                return True
    return False


def budget():
    clock = datetime.now()
    side = (clock.minute % 10) * 60 + clock.second
    if (
        side < 330
        or locked(DASH / "collector/.inspect.lock")
        or locked(DASH / "relations/state/run.lock")
    ):
        return 0
    # The original job runs every ten minutes; extension runs at :05:45/:35:45. Yield before either.
    if clock.minute%30 == 5 and clock.second==45:
        return 0
    remain = 600 - side - 65
    ext = (5 * 60 + 45 - (clock.minute % 30) * 60 - clock.second) % (30 * 60)
    return max(0, min(remain, ext - 45, 180))


def redact(text, listed, secret):
    if secret:
        text = text.replace(secret, "[private]")
    for d in listed:
        if d.get("name"):
            text = text.replace(d["name"], "[device]")
    text = re.sub(
        r"(?:\d{1,3}[.]){3}\d{1,3}|(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}|[0-9A-Fa-f]{32,}",
        "[id]",
        text,
    )
    return text


def execute(tag, container, args, limit, listed, secret, user, stdin=None):
    if limit < 7:
        return {"step": tag, "status": "deferred", "at": now()}
    env = (
        ["--env", "HOME=/home/netdisco", "--env", "NETDISCO_HOME=/home/netdisco"]
        if user == "netdisco"
        else []
    )
    cmd = [
        "podman",
        "exec",
        "-i",
        "--user",
        user,
        *env,
        container,
        "timeout",
        "-k",
        "3",
        str(limit),
        *args,
    ]
    begin = now()
    try:
        result = subprocess.run(
            cmd, input=stdin or "", text=True, capture_output=True, timeout=limit + 10
        )
        output = redact((result.stdout or "") + "\n" + (result.stderr or ""), listed, secret)
        rc = result.returncode
    except subprocess.TimeoutExpired:
        return dict(step=tag, status="timeout", at=begin, finished=now())
    lines = [l.strip() for l in output.splitlines() if l.strip()]
    problems = [
        l[:165]
        for l in lines
        if re.search(
            r"could not connect|error|fail|timed? out|unknown (?:option|module)|permission denied|not found|no such|refused|disconnected|Can't |not allowed|no access",
            l,
            re.IGNORECASE,
        )
    ]
    return dict(
        step=tag,
        status="ok" if rc == 0 else ("timeout" if rc in (124, 137, 143) else "failed"),
        code=rc,
        at=begin,
        finished=now(),
        diagnostic=problems[-2:] if rc or problems else [],
    )


ADD_PHP = r"""require '/opt/librenms/vendor/autoload.php'; $app=require '/opt/librenms/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$p=json_decode(stream_get_contents(STDIN),true,512,JSON_THROW_ON_ERROR);
if (App\Models\Device::where('hostname',$p['ip'])->exists()) {exit(0);}
$rc=Illuminate\Support\Facades\Artisan::call('device:add',['device spec'=>$p['ip'],'--v2c'=>true,'--community'=>$p['ro'],'--no-interaction'=>true]);
if($rc) {fwrite(STDERR,Illuminate\Support\Facades\Artisan::output());} exit($rc);"""


def nd_native_job(seed, op, started, limit):
    """First discovery queues its own node/ARP jobs. Do not race the native single worker."""
    token = load(SITE / "net-api.json")["token"]
    api = LocalAPI(15000, token)
    field = "last_macsuck" if op == "macsuck" else "last_arpnip"
    end = time.monotonic() + max(0, limit - 3)
    while time.monotonic() < end and budget() >= 6:
        try:
            observed = timestamp(api.get("/api/v1/object/device/" + seed["ip"]).get(field))
            if observed and observed >= started:
                return dict(step=op, status="ok", at=started, finished=now(), nativeWorker=True)
        except (EvidenceError, OSError, ValueError):
            pass
        time.sleep(2)
    return dict(step=op, status="deferred", at=started, finished=now(), nativeWorker=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--seed")
    ap.add_argument("--provider", choices=["netdisco", "librenms", "both"], default="both")
    a = ap.parse_args()
    STATE.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (STATE / "poll.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("another pilot refresh owns the window")
            return
        listed = load(SITE / "targets.json")
        authorized = {r["ip"] for r in load(DASH / "collector/targets.json")}
        if (
            not listed
            or len({v["ip"] for v in listed}) != len(listed)
            or any(str(ipaddress.IPv4Address(v["ip"])) not in authorized for v in listed)
        ):
            raise ValueError("试点资料与基础登记清单不一致")
        routine_keys = load(SITE / "routine-keys.json", [])
        routine = [s for s in listed if not routine_keys or s["key"] in routine_keys]
        if not routine:
            raise ValueError("routine selection has no registered targets")
        slot = load(STATE / "rotation.json", {"next": 0})
        if a.seed:
            seed = next((s for s in listed if s["key"] == a.seed), None)
            if seed is None:
                raise SystemExit("unknown registered role")
        else:
            seed = routine[slot["next"] % len(routine)]
        if budget() < 25:
            save(
                STATE / "last-cycle.json", dict(at=now(), status="deferred", reason="基础或关系巡检优先")
            )
            print("本窗口为既有任务让行")
            return
        sec = (DASH / "relations/site/.snmp-community").read_text().rstrip("\r\n")
        receipts = load(STATE / "jobs.json", {})
        ip = seed["ip"]
        nd = ("netdisco", "both")
        ln = ("librenms", "both")
        tasks = []
        if a.provider in nd:
            for op in (
                ["discover", "macsuck", "arpnip"] if seed["key"] == "core" else ["discover", "macsuck"]
            ):
                tasks.append(
                    (
                        "netdisco",
                        op,
                        "opsobs-nd-backend",
                        nd_command(seed, op),
                        "netdisco",
                        None,
                    )
                )
        if a.provider in ln:
            tasks.append(
                (
                    "librenms",
                    "enroll",
                    "opsobs-ln-app",
                    ["php", "-r", ADD_PHP],
                    "librenms",
                    json.dumps({"ip": ip, "ro": sec}),
                )
            )
            mods = libre_modules(seed)
            args = ["/opt/librenms/lnms", "device:discover", ip, "--no-ansi", "--no-interaction"]
            for mod in mods:
                args.extend(["-m", mod])
            tasks.append(("librenms", "discover", "opsobs-ln-app", args, "librenms", None))
        deadline = time.monotonic() + budget()
        for platform in ("netdisco", "librenms"):
            selected = [j for j in tasks if j[0] == platform]
            if not selected:
                continue
            prev = receipts.setdefault(seed["key"], {}).get(platform, {})
            report = dict(at=now(), status="running", steps=[], lastSuccessAt=prev.get("lastSuccessAt"))
            report.update(nd_receipt(seed, provider=platform))
            first_nd = False
            if platform == "netdisco":
                try:
                    client = LocalAPI(15000, load(SITE / "net-api.json")["token"])
                    client.get("/api/v1/object/device/" + ip)
                except EvidenceError as ex:
                    first_nd = str(ex) == "API HTTP 404"
            receipts[seed["key"]][platform] = report
            save(STATE / "jobs.json", receipts)
            for _, op, cont, args, user, payload in selected:
                limit = int(min(75, budget(), deadline - time.monotonic()))
                if first_nd and op in ("macsuck", "arpnip"):
                    result = nd_native_job(seed, op, report["at"], limit)
                else:
                    result = execute(op, cont, args, limit, listed, sec, user, payload)
                report["steps"].append(result)
                if result["status"] != "ok":
                    break
            report["status"] = (
                "ok"
                if len(report["steps"]) == len(selected)
                and all(s["status"] == "ok" for s in report["steps"])
                else report["steps"][-1]["status"]
            )
            report["finished"] = now()
            if report["status"] == "ok":
                report["lastSuccessAt"] = report["finished"]
            save(STATE / "jobs.json", receipts)
            print(
                seed["display"],
                platform,
                report["status"],
                [(s["step"], s["status"]) for s in report["steps"]],
                flush=True,
            )
        if not a.seed:
            save(STATE / "rotation.json", {"next": (slot["next"] + 1) % len(routine)})
        summary = {p: r["status"] for p, r in receipts.get(seed["key"], {}).items()}
        outcome = "ok" if summary and all(x == "ok" for x in summary.values()) else "partial"
        if "deferred" in summary.values():
            outcome = "deferred"
        save(
            STATE / "last-cycle.json", dict(at=now(), status=outcome, seed=seed["key"], sources=summary)
        )


if __name__ == "__main__":
    main()
