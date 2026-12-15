#!/usr/bin/env python3
"""Read-only access switch observations. No discovery beyond the managed inventory."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import time

from collect_relations import baseline_locked, now, publish, read, registered, schedule_window
from evidence import (BR_PORT_IF, IF_NAME, ARP, Q_PORT, Q_STATUS, VLAN_FDB, key,
                      mac, managed_id, label, port_key, query_instances)
from position_history import epoch, save
from snmp_read import Reader, ReadError, arcs
import re

HERE=Path(__file__).resolve().parent
LIMIT=8192
# More than a full 110 s observation budget apart. Normal timer cadence is 600 s.
MIN_SEPARATION=180


def unordered(reader):
    """Two legacy models enumerate (FDB, MAC) in hardware order, not OID order."""
    root=arcs(Q_PORT)
    cursor=root
    rows={}
    while len(rows)<LIMIT:
        batch=reader.request([cursor],'bulk',20)
        if not batch:
            break
        for oid,value in batch:
            if oid[:len(root)]!=root or value is None:
                return rows,'complete' if rows else 'empty-or-unsupported'
            idx=oid[len(root):]
            if len(idx)!=7 or idx in rows or len(rows)>=LIMIT:
                return rows,'partial'
            rows[idx]=value
            cursor=oid
    return rows,'limited'


def exclusions(relations,topology):
    denied=set()
    for link in topology.get('edges',[])+relations.get('edges',[]):
        if link.get('kind') not in (None,'lldp'):
            continue
        for side in ('a','b'):
            if link.get(side+'Port'):
                denied.add((link[side],port_key(link[side+'Port'])))
    return denied


def read_switch(reader,target,device,denied):
    ident=managed_id(target)
    legacy=target.get('model','').upper().startswith(('S5110','S5024'))
    ports,quality=unordered(reader) if legacy else reader.column(Q_PORT,LIMIT,28)
    if quality!='complete':
        return [],len(ports),'转发表未完整返回'
    bridge,q=reader.column(BR_PORT_IF,1024,25)
    if q!='complete':
        return [],len(ports),'桥端口映射不完整'
    mapping=defaultdict(set)
    if not legacy:
        table,q=reader.column(VLAN_FDB,LIMIT,32)
        if q!='complete':
            return [],len(ports),'VLAN 映射未完成'
        for idx,fid in table.items():
            if len(idx)==2 and 1<=idx[1]<=4094:
                mapping[fid].add(idx[1])
    interfaces=device['interfaces']['rows']
    lag=device.get('tables',{}).get('dot3adAggPortEntry',{})
    field='dot3adAggPortAttachedAggID'
    attached={row['index']:row['values'].get(field) for row in lag.get('rows',[])}
    membership=lag.get('quality',{}).get(field,lag.get('status'))
    has_lag=any(p.get('type')==161 for p in interfaces) or any(
        sid==ident and re.match(r'^(?:bridge-aggregation|route-aggregation|bagg|ragg|port-channel|po\d|trk\d|lag\d)',p)
        for sid,p in denied)
    uncertain=membership!='complete' and not (membership=='empty-or-unsupported' and not has_lag)
    # LLDP may advertise only the logical interface. Exclude its physical members too.
    members={idx for idx,value in attached.items() if type(value) is int and value>0}
    physical={int(p['index']):p for p in interfaces if p.get('type') in (6,117)
              and p['index'] not in members}
    grouped=defaultdict(list)
    for idx,bport in ports.items():
        if not bport:
            continue
        if len(idx)!=7 or any(v>255 for v in idx[1:]) or (bport,) not in bridge:
            return [],len(ports),'地址或端口索引无法核验'
        p=physical.get(bridge[bport,])
        if (not p or p.get('oper')!=1 or (ident,port_key(p['name'])) in denied):
            continue
        hw=mac(bytes(idx[1:]))
        if hw:
            grouped[p['index']].append((idx,hw,p))
    # One address across the whole physical port. Exclude shared/downstream ports.
    candidates=[group[0] for group in grouped.values() if len(group)==1]
    if not candidates:
        return [],len(ports),None
    statuses,ok=query_instances(reader,Q_STATUS,[e[0] for e in candidates],alternate=not legacy)
    names,ok2=query_instances(reader,IF_NAME,[(int(e[2]['index']),) for e in candidates])
    if not ok or not ok2:
        return [],len(ports),'动态状态或接口名称缺测'
    result=[]
    for idx,hw,p in candidates:
        if statuses.get(idx)!=3 or label(names.get((int(p['index']),)))!=p['name']:
            continue
        vids=mapping[idx[0]]
        vlan=next(iter(vids)) if len(vids)==1 else None
        result.append(dict(device=ident,name=target['n'],scope=target.get('scope'),
            aggregationUnknown=(uncertain and attached.get(p['index'])!=0) or
                               (p['index'] in attached and type(attached[p['index']]) is not int),
            mac=bytes.fromhex(hw).hex(':'),vlan=vlan,port=p['name'],
            key=key(ident,device['seriesKey'],p['seriesKey'],hw,str(vlan))))
    reason='聚合成员表缺测，未确认的端口仅作线索' if any(r['aggregationUnknown'] for r in result) else None
    return result,len(ports),reason


def arp_claims(reader,target,device):
    raw,q=reader.column(ARP,9000,32)
    if q!='complete':
        return []
    vlan={}
    for p in device['interfaces']['rows']:
        m=re.fullmatch(r'(?i)(?:vlan(?:-?interface|-?if)?|vl)\s*(\d+)',p['name'])
        if m and 1<=int(m[1])<=4094:
            vlan[int(p['index'])]=int(m[1])
    at=now()
    return [dict(ip='.'.join(map(str,i[1:])),mac=v.hex(':'),vlan=vlan[i[0]],at=at,
                 scope=target.get('scope'),source=target['n']+' ARP')
            for i,v in raw.items() if len(i)==5 and i[0] in vlan and mac(v)]


def correlate(records,old,claims,wireless,now_ts,scopes=None):
    by_mac=defaultdict(set)
    wifi=set()
    wifi_ips=defaultdict(set)
    for c in wireless.get('controllers',[]):
        scope=(scopes or {}).get(c.get('id')) or c.get('scope')
        if not scope or c.get('retained') or not 0<=now_ts-epoch(c.get('seenAt'))<=1200:
            continue
        for s in c.get('stations',[]):
            if (s.get('associated') is True and not s.get('retained') and s.get('mac')
                    and 0<=now_ts-epoch(s.get('seenAt'))<=1200):
                hw=s['mac'].lower()
                wifi.add((scope,hw))
                if s.get('ip') and s.get('vlan') and s['ip']!='0.0.0.0':
                    wifi_ips[scope,s['vlan'],s['ip']].add(hw)
    for rec in records:
        by_mac[rec['scope'],rec['mac']].add(rec['key'])
    by_ip=defaultdict(set)
    claimsets=defaultdict(list)
    for c in claims:
        by_ip[c['scope'],c['vlan'],c['ip']].add(c['mac'])
        claimsets[c['scope'],c['vlan'],c['mac']].append(c)
    prior={x['key']:x for x in old.get('records',[]) if not x.get('ambiguous') and not x.get('aggregationUnknown')}
    for rec in records:
        scope,vid,hw=rec['scope'],rec['vlan'],rec['mac']
        ambiguous=not scope or len(by_mac[scope,hw])>1 or (scope,hw) in wifi
        observed=claimsets[scope,vid,hw]
        for c in observed:
            if len(by_ip[scope,vid,c['ip']])>1 or wifi_ips[scope,vid,c['ip']]-{hw}:
                ambiguous=True
        if len({c['ip'] for c in observed})>1:
            ambiguous=True
        rec['claims']=[dict(ip=c['ip'],kind='gateway',at=c['at'],source=c['source'],verified=not ambiguous) for c in observed]
        rec['ips']=sorted({c['ip'] for c in observed})
        rec['ambiguous']=ambiguous
        last=prior.get(rec['key'],{}).get('at')
        rec['stable']=bool(not ambiguous and not rec.get('aggregationUnknown') and vid and last
                           and MIN_SEPARATION<=epoch(rec['at'])-epoch(last)<=1200)
        if rec['stable']:
            rec['previous']=last
    return records


def collect(cfg,root,topology,seconds=110):
    now_ts=int(time.time())
    seconds=min(seconds,schedule_window(datetime.now())-4)
    lock=Path(cfg['baselineLock'])
    if seconds<20 or baseline_locked(lock):
        raise RuntimeError('baseline window')
    end=time.monotonic()+seconds
    targets=registered(cfg['infraTargets'])
    access=[d for d in targets if '接入交换机' in d.get('role','')]
    previous=read(root/'previous.json',{})
    devices={d['id']:d for d in previous.values()}
    out=Path(cfg['output'])
    rel=read(out,{})
    if not 0<=now_ts-epoch(rel.get('finishedAt'))<=3900 or rel.get('attempt',{}).get('status') not in ('completed','partial'):
        raise RuntimeError('no recent neighbor evidence')
    denied=exclusions(rel,topology)
    sources={s['id']:s for s in rel['sources']}
    scopes={n['id']:n['scope'] for n in rel.get('nodes',[]) if n.get('scope')}
    credential=Path(cfg['credentialFile']).read_text().rstrip('\r\n')
    def available():
        return time.monotonic()<end and not baseline_locked(lock)
    def usable(d):
        return d and not d.get('retained') and 0<=now_ts-epoch(d.get('seenAt'))<=1500
    claims=[]
    for target in targets:
        if '核心交换机' not in target.get('role','') or not available():
            continue
        d=devices.get(managed_id(target))
        if usable(d):
            try:
                gateway=dict(target,scope=scopes.get(managed_id(target)) or target.get('scope'))
                claims.extend(arp_claims(Reader(target['ip'],credential,timeout=1.2,
                              deadline=min(end,time.monotonic()+6)),gateway,d))
            except ReadError:
                pass
    def read_target(target):
        ident=managed_id(target)
        target=dict(target,scope=scopes.get(ident) or target.get('scope'))
        src=dict(id=ident,name=target['n'],status='partial',rows=0,at=None)
        d=devices.get(ident)
        if not target['scope']:
            return dict(src,reason='管理域未核实'),[]
        if not usable(d) or sources.get(ident,{}).get('lldp')!='complete':
            return dict(src,reason='缺少近期接口或邻居证据'),[]
        lag=d.get('tables',{}).get('dot3adAggPortEntry',{})
        src['aggregationStatus']=lag.get('quality',{}).get('dot3adAggPortAttachedAggID',
                                                          lag.get('status','unavailable'))
        if not available():
            return dict(src,reason='让行或超时'),[]
        large=sources[ident].get('fdbCoverage',{}).get('vlanRows',0)>512
        reader=Reader(target['ip'],credential,timeout=1.25,deadline=min(end,time.monotonic()+(26 if large else 9)))
        try:
            results,count,reason=read_switch(reader,target,d,denied)
        except ReadError:
            return dict(src,reason='读取超时或无效应答'),[]
        at=now()
        src.update(rows=count,at=at,reason=reason,status='complete' if not reason else 'partial')
        return src,[dict(x,at=at) for x in results]
    def poll(target):
        started=time.monotonic()
        src,rows=read_target(target)
        src['elapsedMs']=round((time.monotonic()-started)*1000)
        return src,rows
    access.sort(key=lambda d: -sources.get(managed_id(d),{}).get('fdbCoverage',{}).get('vlanRows',0))
    with ThreadPoolExecutor(max_workers=4) as pool:
        results=list(pool.map(poll,access))
    summaries=[s for s,_ in results]
    rows=[v for _,records in results for v in records]
    records=correlate(rows,read(root/'access.json',{}),claims,read(out.parents[1]/'wireless.json',{}),int(time.time()),scopes)
    return dict(generatedAt=now(),expected=len(access),complete=sum(s['status']=='complete' for s in summaries),
                stable=sum(x['stable'] for x in records),ambiguous=sum(x['ambiguous'] for x in records),
                single=sum(not x['stable'] and not x['ambiguous'] for x in records),sources=summaries,records=records)


def main():
    import quality
    os.umask(0o077)
    started=time.monotonic()
    root=HERE/'metrics-state'
    with (HERE/'collection.lock').open('rb') as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            quality.skipped(root,'access','其他采集正在运行')
            print('access deferred for another poll')
            return
        try:
            report=collect(read(HERE/'site.json'),root,read(HERE.parent/'topology/current.json'))
        except RuntimeError as exc:
            quality.skipped(root,'access','基础巡检窗口让行' if str(exc)=='baseline window' else '邻居证据缺失或过期')
            print('access deferred',str(exc))
            return
        publish(root/'access.json',report,0o600)
        with closing(sqlite3.connect(root/'positions.sqlite3',timeout=5)) as db,db:
            samples=[(p['mac'],epoch(p['at']),'learned',p['scope'],p['name'],p['port'],'',p['vlan'])
                     for p in report['records'] if p['stable']]
            save(db,samples,int(time.time()))
        quality.access_run(root,report,time.monotonic()-started)
        print(json.dumps({k:v for k,v in report.items() if k not in ('records','sources')}))


if __name__=='__main__':
    main()
