#!/usr/bin/env python3
"""Independent, low-priority observation cycle. The baseline collector is never invoked or locked."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import tempfile
import time
import quality

from evidence import gateway_networks, endpoint, fdb, gateway_arp, lldp, managed_id, scoped_macs
from snmp_read import Reader, ReadError
from topology import compose, stamp_section


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def read(path, default=None):
    if not Path(path).is_file() and default is not None:return default
    with open(path, encoding="utf-8-sig") as fh:return json.load(fh)


def publish(path, item, mode):
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w",dir=path.parent,encoding="utf-8",delete=False) as fh:
        temp=Path(fh.name)
        json.dump(item,fh,ensure_ascii=False,separators=(",",":"))
        fh.flush()
        os.fchmod(fh.fileno(),mode)
    try:os.replace(temp,path)
    finally:temp.unlink(missing_ok=True)


def registered(path):
    rows=read(path)
    if not isinstance(rows,list):raise ValueError("清单需为数组")
    used=set()
    for d in rows:
        addr=ipaddress.IPv4Address(d["ip"])
        if not d.get("n") or addr.is_multicast or addr.is_unspecified or addr.is_loopback:
            raise ValueError("登记目标无效")
        ident=managed_id(d)
        if ident in used:raise ValueError("清单内同作用域目标重复")
        used.add(ident)
    return rows


def baseline_locked(path):
    try:
        st=path.stat()
    except FileNotFoundError:
        return False
    inode=(os.major(st.st_dev),os.minor(st.st_dev),st.st_ino)
    with open("/proc/locks",encoding="ascii") as fh:
        for line in fh:
            fields=line.split()
            if len(fields)<6 or fields[1]!="FLOCK":continue
            parts=fields[5].split(":")
            if len(parts)==3 and (int(parts[0],16),int(parts[1],16),int(parts[2]))==inode:return True
    return False


def schedule_window(clock, period=600):
    seconds=(clock.minute*60+clock.second)%period
    # The existing ten-minute job keeps its start window and a full minute before its next trigger.
    return 0 if seconds<75 else max(0,period-seconds-65)


def previous_attempt(output, status, reason, at):
    previous=read(output,{"schema":1,"observedAt":None,"nodes":[],"edges":[],"sources":[],"counts":{},"gateways":[]})
    previous["attempt"]=dict(at=at,status=status,reason=reason)
    publish(output,previous,0o644)
    print(json.dumps(previous["attempt"],ensure_ascii=False))


def snapshot(cfg, start, end, cache):
    infra=registered(cfg["infraTargets"]);leaves=registered(cfg["otherTargets"])
    if {managed_id(v) for v in infra}&{managed_id(v) for v in leaves}:raise ValueError("两个清单有重复登记")
    secret=Path(cfg["credentialFile"]).read_text(encoding="utf-8").rstrip("\r\n")
    if not secret:raise ValueError("缺少本机只读凭据")
    lockfile=Path(cfg["baselineLock"])
    workers=min(6,max(1,int(cfg.get("workers",4))))
    previous=read(cfg["baselineLatest"],{})
    failed=set()
    if previous.get("ts"):
        age=time.time()-datetime.fromisoformat(previous["ts"]).timestamp()
        if 0<=age<=1500:failed={d["n"] for d in previous.get("devices",[]) if d.get("on")==0 and d.get("n")}
    def available():
        return time.monotonic()<end and not baseline_locked(lockfile)
    def agent(d):
        return Reader(d["ip"],secret,timeout=1.25,deadline=min(end,time.monotonic()+27))
    def poll_leaf(d):
        if not available():return dict(status="deferred")
        try:return dict(endpoint(agent(d),d),readAt=now())
        except (ReadError,OSError):return dict(status="unavailable")
    def poll_gateway(d):
        if not available() or d["n"] in failed:return dict(status="deferred",matches=[])
        reader=agent(d)
        try:
            arp=gateway_arp(reader,{l["ip"] for l in leaves if l.get("scope","default")==d.get("scope","default")})
            arp['readAt']=now()
        except (ReadError,OSError):
            arp=dict(status="unavailable",matches=[])
        try:
            arp["networks"]=dict(gateway_networks(reader),at=now())
        except (ReadError,OSError):
            arp["networks"]=dict(status="unavailable",rows=[])
        return arp
    gwset=set(cfg.get("gateways",[]))
    gateways=[d for d in infra if d["ip"] in gwset] if gwset else [d for d in infra if "核心" in d.get("role","")]
    if gwset-{d["ip"] for d in infra}:raise ValueError("网关不在已登记的基础目标清单")
    with ThreadPoolExecutor(max_workers=workers) as pool:
        hosts=dict(zip(map(managed_id,leaves),pool.map(poll_leaf,leaves)))
        arps=list(pool.map(poll_gateway,gateways))
        rows={};gsummary=[]
        for d,a in zip(gateways,arps):
            rows.setdefault(d.get("scope","default"),[]).extend(dict(e,gateway=d["n"]) for e in a["matches"])
            gsummary.append(dict(name=d["n"],id=managed_id(d),scope=d.get('scope','default'),
                                 status=a["status"],matched=len(a["matches"]),at=a.get("readAt",start),
                                 networks=a.get('networks',{'status':'deferred','rows':[]})))
        macs,conflicts=scoped_macs(leaves,hosts,rows)
        def poll_switch(d):
            partial=dict(status="deferred")
            if d["n"] in failed or not available():return partial,partial
            reader=agent(d)
            try:nbr=dict(lldp(reader),readAt=now())
            except (ReadError,OSError):nbr=dict(status="unavailable")
            if not available():return nbr,partial
            if str(d.get("model","")).upper().startswith(("S5110","S5024")):
                reader.timeout=2.6
            try:table=dict(fdb(reader,macs,d.get("scope","default"),d.get("model","")),readAt=now())
            except (ReadError,OSError):table=dict(status="unavailable")
            return nbr,table
        facts=list(pool.map(poll_switch,infra))
    valid={managed_id(d) for d in infra+leaves}
    cache={k:v for k,v in cache.items() if k in valid}
    for i,record in hosts.items():
        c=cache.setdefault(i,{})
        c["device"]=stamp_section(c.get("device"),record,start)
    for d,(nbr,table) in zip(infra,facts):
        i=managed_id(d);c=cache.setdefault(i,{})
        c["lldp"]=stamp_section(c.get("lldp"),nbr,start,("peers",lambda r:(r["localNumber"],r.get("remoteChassis") or r.get("remoteName"),r["remotePortId"] or r.get("remoteIndex"))))
        c["fdb"]=stamp_section(c.get("fdb"),table,start,("rows",lambda r:(r["target"],r["bridgePort"],r.get("vlan"),r["method"])))
    model=compose(infra,leaves,cache,start,conflicts,gsummary,cfg.get("importance",{}))
    model["collector"]=cfg.get("collectorLabel","登记管理服务器")
    model["finishedAt"]=now()
    model["policy"]={"job":"扩展发现","priority":"P3 例行","workers":workers,
                     "importance":"按业务单独登记","intervalMinutes":30}
    incomplete=sum(1 for s in model["sources"] if s["lldp"] in ("partial","limited","deferred","unavailable") or s["fdb"] in ("partial","limited","deferred","unavailable"))
    model["coverage"]={"sourcesIncomplete":incomplete,"endpointNoReply":len(leaves)-model["counts"]["responding"],
                       "scope":"已登记基础设备与外设；其他邻居通过通告被动发现"}
    if incomplete or model["coverage"]["endpointNoReply"]:model["attempt"]["status"]="partial"
    return model,cache


def run(config):
    cfg=read(config)
    state=Path(cfg["stateDir"]);out=Path(cfg["output"])
    state.mkdir(parents=True,exist_ok=True)
    with (state/"run.lock").open("a") as handle:
        try:fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            print("扩展发现已有一轮在运行");return
        start=now()
        try:
            window=schedule_window(datetime.now())
            if window<25 or baseline_locked(Path(cfg["baselineLock"])):
                quality.skipped(state.parent/'metrics-state','relations','基线巡检占用窗口')
                previous_attempt(out,"deferred","本轮为基础巡检让行",start);return
            limit=min(window,180,max(15,int(cfg.get("budgetSeconds",150))))
            model,cache=snapshot(cfg,start,time.monotonic()+limit,read(state/"observations.json",{}))
            publish(state/"observations.json",cache,0o600)
            publish(out,model,0o644)
            quality.relation_run(state.parent/'metrics-state',model)
            print(json.dumps(dict(at=start,finished=model["finishedAt"],counts=model["counts"],coverage=model["coverage"]),ensure_ascii=False))
        except (OSError,ValueError,KeyError,TypeError,ReadError) as exc:
            previous_attempt(out,"failed","扩展来源或配置不可用（"+type(exc).__name__+"）",start)
            raise SystemExit(1)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config",type=Path,default=Path(__file__).with_name("site.json"))
    run(parser.parse_args().config)
