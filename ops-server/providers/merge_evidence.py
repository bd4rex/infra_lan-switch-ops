"""Correlate platform observations in one routing scope while preserving port and observation time."""

import hashlib
import hmac
import re
from collections import Counter, defaultdict
from datetime import datetime

from adapters import address, label, port_key, valid_mac, vid

PLATFORMS = ("netdisco", "librenms")


def digest(secret, *parts):
    msg = "\x00".join(str(x) for x in parts).encode()
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()[:20]


ADDRESS_FIELD = re.compile(
    r"(?i)(?:\b\d{1,3}\.){3}\d{1,3}\b|(?:[a-f0-9]{2}[:-]){5}[a-f0-9]{2}|(?:[a-f0-9]{4}[.-]){2}[a-f0-9]{4}|\b[a-f0-9]{12}\b|(?:\b[a-f0-9]{0,4}:){3,}[a-f0-9:]{0,30}"
)


def public_label(secret, value):
    if not value:
        return None
    if ADDRESS_FIELD.search(str(value)):
        return "地址型标识 P-" + digest(secret, "redact", value)[:10]
    return value


def near(left, right, seconds=600):
    if not left or not right:
        return False
    return abs((datetime.fromisoformat(left) - datetime.fromisoformat(right)).total_seconds()) <= seconds


def newest(*times):
    return max((t for t in times if t), default=None)


def oldest(*times):
    return min((t for t in times if t), default=None)


def recent(observed, as_of):
    if not observed or not as_of:
        return False
    age = (datetime.fromisoformat(as_of) - datetime.fromisoformat(observed)).total_seconds()
    return -60 <= age <= 7200


def usable_flag(m):
    return (
        not m.get("apiIssue")
        and m.get("pollStatus") == "ok"
        and recent(m.get("observedAt"), m.get("apiAt"))
    )


def summary_stats(m):
    return {
        k: m.get(k)
        for k in (
            "apiAt",
            "apiIssue",
            "observedAt",
            "deviceAt",
            "raw",
            "ports",
            "pollAt",
            "pollStatus",
            "lastSuccessAt",
            "linkIssue",
            "arpIssue",
            "collectionScope",
            "omissions",
        )
    }


def aggregate(seeds, cache, native, native_state, secret, as_of=None):
    if not as_of:
        as_of = newest(*(v.get('apiAt') for data in cache.values() for v in data.values()))
    nodes = {n["id"]: n for n in native.get("nodes", [])}
    enrolled = {n["id"]: n for n in nodes.values() if n["category"] == "登记外设"}
    by_ip = defaultdict(set)
    by_name = defaultdict(set)
    for n in nodes.values():
        scope = n.get("scope", "default")
        if n.get("address"):
            by_ip[scope, n["address"]].add(n["id"])
        if n.get("name"):
            by_name[scope, n["name"].strip().casefold()].add(n["id"])
    verified = defaultdict(set)
    identity_at = {}
    infra_macs = set()
    for nid, n in nodes.items():
        scope = n.get("scope", "default")
        saved = native_state.get(nid, {})
        if nid in enrolled:
            record = saved.get("device", {})
            mac = valid_mac(record.get("hardware"))
            if (
                mac
                and record.get("status") == "complete"
                and not n.get("identityConflict")
                and near(record.get("observedAt"), native.get("finishedAt"), 7200)
                and recent(record.get("observedAt"), as_of)
                and recent(native.get("finishedAt"), as_of)
            ):
                verified[scope, mac].add(nid)
                identity_at[nid] = record['observedAt']
        elif n["category"] == "基础设备":
            chassis = saved.get("lldp", {}).get("chassis", "")
            if chassis.startswith("4:") and valid_mac(chassis[2:]):
                infra_macs.add((scope, valid_mac(chassis[2:])))
    inter = set()
    native_sets = defaultdict(set)
    native_unknown = Counter()
    leaf_macs = defaultdict(set)
    for (_, m), ids in verified.items():
        for nid in ids:
            leaf_macs[nid].add(m)
    for e in native.get("edges", []):
        if not e.get("current"):
            continue
        if e["kind"] == "lldp":
            if nodes.get(e["b"], {}).get("category") == "基础设备" or nodes.get(e["b"], {}).get(
                "role"
            ) in ("桥接设备", "路由设备", "无线 AP"):
                inter.add((e["a"], port_key(e["aPort"])))
            if nodes.get(e["b"], {}).get("category") == "基础设备":
                inter.add((e["b"], port_key(e["bPort"])))
        elif e["kind"] == "fdb":
            vv = vid(e.get("vlan"))
            ms = leaf_macs.get(e["b"], set())
            if len(ms) == 1 and vv and not e["aPort"].startswith("桥端口"):
                native_sets[e["a"]].add((next(iter(ms)), vv, port_key(e["aPort"])))
            else:
                native_unknown[e["a"]] += 1
    vlan_arp = defaultdict(set)
    claims = defaultdict(set)
    ip_evidence = defaultdict(set)
    mac_vlans = defaultdict(set)
    for s in seeds:
        scope = s.get("scope", "default")
        for provider in PLATFORMS:
            data = cache.get(s["key"], {}).get(provider, {})
            for hw in data.get("ownMacs", []):
                infra_macs.add((scope, hw))
            for r in data.get("rows", []):
                if r["vlan"]:
                    mac_vlans[scope, r["mac"]].add(r["vlan"])
            for a in data.get("arp", []):
                if a["context"].casefold() not in ("", "default", scope.casefold()) or not a["vlan"]:
                    continue
                vlan_arp[scope, a["vlan"], a["mac"]].add(a["ip"])
                # Older cached LibreNMS rows borrowed last_discovered. These have
                # no row clock provenance and must stay hints after an upgrade.
                source = a.get('timeSource') or ''
                observed = a.get('at') if provider != 'librenms' or source in (
                    'last_seen', 'last_seen_at', 'updated_at') else None
                trusted = (usable_flag(data) and not data.get('arpIssue') and
                           recent(observed,data.get('apiAt')) and recent(observed,as_of))
                if trusted:
                    claims[scope, a["vlan"], a["ip"]].add(a["mac"])
                ip_evidence[scope,a["vlan"],a["mac"]].add(
                    (a['ip'],'gateway',observed or '',s['key'],provider,trusted,source,data.get('apiAt') or ''))
    locations = defaultdict(dict)
    nodesets = {}
    port_macs = defaultdict(set)
    candidates = {}
    private = {}
    per_seed = []
    known = defaultdict(list)
    for s in seeds:
        sk = s["key"]
        sid = s["managedId"]
        scope = s.get("scope", "default")
        report = dict(
            key=sk,
            display=s["display"],
            nativeId=sid,
            nativeAt=native.get("observedAt"),
            nativeComparable=len(native_sets[sid]),
            nativeUnaligned=native_unknown[sid],
            sources={},
            links=[],
        )
        all_links = set()
        for prov in PLATFORMS:
            src = cache.get(sk, {}).get(prov, {})
            report["sources"][prov] = summary_stats(src)
            exact = {}
            for l in src.get("links", []):
                name = label(l.get("peer")).casefold()
                ip = address(l.get("peerIp"))
                ids = by_ip.get((scope, ip), set()) if ip else set()
                if not ids and name:
                    ids = by_name.get((scope, name), set())
                nxt = next(iter(ids)) if len(ids) == 1 else None
                pp = port_key(l["port"])
                if pp and (nxt or l.get("peer") or ip):
                    inter.add((sid, pp))
                if nxt == sid or not nxt:
                    continue
                k = (prov, pp, nxt, l["peerPort"])
                if k not in all_links:
                    report["links"].append(
                        dict(
                            source=prov,
                            port=public_label(secret, l["port"]),
                            peerId=nxt,
                            peerPort=public_label(secret, l["peerPort"]),
                            method=public_label(secret, l["protocol"]),
                            at=src.get("deviceAt"),
                        )
                    )
                    all_links.add(k)
                if nodes.get(nxt, {}).get("category") == "基础设备" and l.get("peerPort"):
                    inter.add((nxt, port_key(l["peerPort"])))
            for row in src.get("rows", []):
                m = row["mac"]
                v = row["vlan"]
                pk = port_key(row["port"])
                if not pk:
                    continue
                port_macs[(sid, pk)].add(m)
                if v:
                    idx = (m, v, pk)
                    exact[idx] = newest(exact.get(idx), row["at"])
                if (scope, m) in infra_macs:
                    continue
                scope_key = str(v) if v else "unscoped@" + sid
                key = "N-" + digest(secret, "node", scope, scope_key, m)
                c = candidates.setdefault(
                    key,
                    dict(
                        id=key,
                        scope="S-" + digest(secret, "scope", scope)[:6],
                        vlan=v,
                        registeredId=None,
                        identityConflict=False,
                        vendor=None,
                        first=None,
                        last=None,
                        locations=[],
                    ),
                )
                pp = private.setdefault(key, dict(mac=m, scope=scope, vlan=v, ips=set()))
                pp["ips"].update(row.get("ips", []))
                for ip in row.get("ips",[]):
                    # A provider can attach host IPs without a VLAN-specific observation.
                    ip_evidence[scope,v,m].add((ip,'hint',row.get('ipTimes',{}).get(ip) or '',sk,prov,False,'',src.get('apiAt') or ''))
                pp["ips"].update(vlan_arp.get((scope, v, m), set()))
                c["first"] = oldest(c["first"], row.get("first"), row.get("at"))
                c["last"] = newest(c["last"], row.get("at"))
                if row.get("vendor"):
                    c["vendor"] = public_label(secret, row["vendor"])
                where = locations[key].setdefault(
                    (sk, pk),
                    dict(seed=sk, port=public_label(secret, row["port"]), reports={}, flagged=False),
                )
                where["reports"][prov] = newest(where["reports"].get(prov), row["at"])
                where["flagged"] = where["flagged"] or row.get("inter", False)
                if row.get("attachment") == "wireless":
                    where["attachment"] = "wireless"
                    where["accessPoint"] = public_label(secret, row.get("accessPoint"))
                    where["radio"] = row.get("radio")
            nodesets[sk, prov] = exact
            report["sources"][prov]["aligned"] = len(exact) if src.get("raw") is not None else None
            report["sources"][prov]["allLinkRows"] = (
                len(src["links"]) if src.get("links") is not None and not src.get("linkIssue") else None
            )
            report["sources"][prov]["sameAsNative"] = (
                len(set(exact) & native_sets[sid]) if src.get("raw") is not None else None
            )
            report["sources"][prov]["arpRows"] = (
                len(src.get("arp", []))
                if sk == "core"
                and prov == "librenms"
                and src.get("raw") is not None
                and not src.get("arpIssue")
                else None
            )
        nd, ln = nodesets[sk, "netdisco"], nodesets[sk, "librenms"]
        both = nd.keys() & ln.keys()
        ready = all(report["sources"][p].get("raw") is not None for p in PLATFORMS)
        report["overlap"] = len(both) if ready else None
        good = all(usable_flag(cache.get(sk, {}).get(p, {})) for p in PLATFORMS)
        report["nearOverlap"] = (
            sum(
                near(nd[k], ln[k])
                and recent(nd[k], cache[sk]["netdisco"].get("apiAt"))
                and recent(ln[k], cache[sk]["librenms"].get("apiAt"))
                for k in both
            )
            if ready and good
            else None
        )
        per_seed.append(report)
    by_seed = {s["key"]: s for s in seeds}
    duplicate_scopes = set()
    dual_keys = set()
    near_keys = set()
    for key, c in candidates.items():
        pp = private[key]
        scope, m, v = pp["scope"], pp["mac"], pp["vlan"]
        ids = set(verified.get((scope, m), set()))
        vlan_ips = vlan_arp.get((scope, v, m), set())
        conflict = False
        address_ids = set()
        hint_ids = set()
        for ip in vlan_ips:
            registered = {i for i in by_ip.get((scope, ip), set()) if i in enrolled}
            hint_ids.update(registered)
            if m not in claims[scope,v,ip]:
                continue
            if len(claims[scope, v, ip]) > 1:
                conflict = True
            address_ids.update(registered)
        if ids and address_ids and ids != address_ids:
            conflict = True
        c["registeredAddressHint"] = bool(hint_ids)
        if len(mac_vlans[scope, m]) != 1 or not v:
            ids = set()
        if any(nodes.get(i, {}).get("identityConflict") for i in ids):
            conflict = True
        c["identityConflict"] = conflict or len(ids) > 1
        if len(ids) == 1 and not c["identityConflict"]:
            c["registeredId"] = next(iter(ids))
            c["identityAt"] = identity_at[c["registeredId"]]
        c["ipHints"] = len(pp["ips"])
        for (sk, pk), loc in sorted(locations[key].items()):
            sid = by_seed[sk]["managedId"]
            if loc.get("attachment") == "wireless":
                reason = "无线 AP 关联"
            elif (
                (sid, pk) in inter
                or loc["flagged"]
                or re.match(r"^(bagg|ragg|po\d|trk\d|lag\d|aggregate)", pk)
            ):
                reason = "互联或聚合方向"
            elif len(port_macs[sid, pk]) > 1:
                reason = "共享学习方向"
            elif nodes.get(sid, {}).get("tier") != 2:
                reason = "非接入层转发方向"
            elif not v or c["identityConflict"] or len(mac_vlans[scope, m]) != 1:
                reason = "地址作用域待核"
            else:
                reason = "接入层单地址方向"
            del loc["flagged"]
            loc["direction"] = reason
            reports = loc["reports"]
            good = all(
                usable_flag(cache.get(sk, {}).get(p, {}))
                and recent(reports.get(p), cache[sk][p].get("apiAt"))
                for p in PLATFORMS
            )
            loc["near"] = bool(
                v
                and good
                and all(p in reports for p in PLATFORMS)
                and near(reports["netdisco"], reports["librenms"])
            )
            if len(reports) == 2 and v:
                dual_keys.add(key)
            if loc["near"] and v:
                near_keys.add(key)
            loc["accessHint"] = reason == "接入层单地址方向" and loc["near"]
            c["locations"].append(loc)
        hints = [loc for loc in c["locations"] if loc["accessHint"]]
        possible = {
            (loc["seed"], port_key(loc["port"]))
            for loc in c["locations"]
            if loc["direction"] == "接入层单地址方向"
        }
        c["locationStatus"] = (
            "唯一接入口线索"
            if len(hints) == 1 and len(possible) == 1
            else "多处接入口线索"
            if hints
            else "转发或缺测"
        )
        if c["registeredId"]:
            known[c["registeredId"]].append(key)
        if len(mac_vlans[scope, m]) > 1:
            duplicate_scopes.add((scope, m))
        pp["ips"] = sorted(pp["ips"])
        pp["claims"] = [dict(ip=ip,kind=kind,at=at or None,seed=seed,source=source,
                             timeSource=field or None,tableAt=table_at or None,
                             verified=bool(ok and v and not c["identityConflict"] and len(claims[scope,v,ip])==1))
                        for ip,kind,at,seed,source,ok,field,table_at in sorted(ip_evidence[scope,v,m])]
    counts = dict(
        keys=len(candidates),
        registeredIds=len(known),
        unmatched=sum(c["registeredId"] is None for c in candidates.values()),
        accessHints=sum(any(loc["accessHint"] for loc in c["locations"]) for c in candidates.values()),
        uniquePortKeys=sum(c["locationStatus"] == "唯一接入口线索" for c in candidates.values()),
        ambiguousPortKeys=sum(c["locationStatus"] == "多处接入口线索" for c in candidates.values()),
        bothSources=len(dual_keys),
        nearBoth=len(near_keys),
        associatedIp=sum(c["ipHints"] > 0 for c in candidates.values()),
        conflicts=sum(c["identityConflict"] for c in candidates.values()),
        multiVlanMacs=len(duplicate_scopes),
    )
    records = sorted(
        candidates.values(),
        key=lambda c: (not bool(c["registeredId"]), not any(x["near"] for x in c["locations"]), c["id"]),
    )
    if not any(c.get("raw") is not None for seed in cache.values() for c in seed.values()):
        counts = dict.fromkeys(counts)
    return per_seed, records, private, dict(known), counts
