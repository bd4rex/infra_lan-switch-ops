#!/usr/bin/env python3
"""Read only registered infrastructure. Never query discovered hosts or forward user input."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import ipaddress
import os
from pathlib import Path
import time
from datetime import datetime

from collect_relations import now, baseline_locked, schedule_window, registered, publish, read
from evidence import managed_id, gateway_networks
from snmp_read import Reader, ReadError
from path_evidence import collect

HERE = Path(__file__).resolve().parent
CIDR = '1.3.6.1.2.1.4.24.4.1.'
PROTO = {1:'其他', 2:'本地', 3:'管理配置', 4:'ICMP', 5:'EGP', 6:'GGP', 7:'Hello',
         8:'RIP', 9:'IS-IS', 10:'ES-IS', 11:'IGRP', 12:'BBN SPF', 13:'OSPF', 14:'BGP'}
TYPES = {1:'其他',2:'拒绝路由',3:'直连',4:'远端'}


def routes(reader, device, scope):
    # IP-FORWARD-MIB. Use only the ordinary IPv4 table, not policy routes.
    label = {int(p['index']):p['name'] for p in device['interfaces']['rows']}
    columns, states = {}, []
    for k in (5,6,7,11):
        values, st = reader.column(CIDR+str(k),2048,16)
        columns[k]=values
        states.append(st)
        if k==5 and not values:
            return [],st
    partial = any(s!='complete' for s in states)
    result=[]
    at=now()
    for idx, interface in columns[5].items():
        if len(idx)!=13 or idx[8]!=0 or type(interface) is not int:
            partial=True
            continue
        try:
            dest=ipaddress.IPv4Address(bytes(idx[:4]))
            mask=ipaddress.IPv4Address(bytes(idx[4:8]))
            if '01' in format(int(mask),'032b'):
                raise ValueError()
            prefix=ipaddress.IPv4Network((dest,int(mask).bit_count()),strict=True)
            nexthop=ipaddress.IPv4Address(bytes(idx[9:]))
        except (ValueError,OverflowError):
            partial=True
            continue
        rt=columns[6].get(idx)
        proto=columns[7].get(idx)
        if rt not in TYPES or proto is None:
            partial=True
            continue
        metric=columns[11].get(idx)
        result.append(dict(deviceId=device['id'],scope=scope,destination=str(prefix),
                           nextHop=None if nexthop.is_unspecified else str(nexthop),
                           interface=label.get(interface) or ('ifIndex '+str(interface) if interface else None),
                           source=TYPES[rt]+' · '+PROTO.get(proto,'协议 '+str(proto)),
                           metric=metric if type(metric) is int and metric>=0 else None,seenAt=at))
    return result, 'partial' if partial else 'complete'


def snapshot(cfg, inventory, relations, budget):
    registered_targets=registered(cfg['infraTargets'])
    scopes={n['id']:n.get('scope') for n in relations.get('nodes',[]) if n.get('category')=='基础设备'}
    large={n['id'] for n in relations.get('sources',[]) if (n.get('fdbCoverage',{}).get('vlanRows') or 0)>512}
    registered_targets.sort(key=lambda d:(managed_id(d) not in large,'核心' not in d.get('role','')))
    credential=Path(cfg['credentialFile']).read_text().rstrip('\r\n')
    until=time.monotonic()+budget
    initial=now()

    def poll(t):
        begin=time.monotonic()
        ident=managed_id(t)
        d=inventory.get(ident,{})
        scope=scopes.get(ident) or t.get('scope')
        base=dict(id=ident,name=t['n'],model=t.get('model'),address=t['ip'],scope=scope,
                  ports=[],status='deferred',quality={},seenAt=None)
        report=dict(id=ident,name=t['n'],scope=scope,status='deferred',seenAt=None,count=0)
        want_routes=any(k in t.get('role','') for k in ('核心','汇聚','控制器'))
        is_switch='交换机' in t.get('role','')
        fresh=False
        if d.get('seenAt'):
            age=time.time()-datetime.fromisoformat(d['seenAt']).timestamp()
            fresh=0<=age<=1500
        if (not fresh or not scope or not d.get('seriesKey') or d.get('address')!=t['ip'] or d.get('retained')
                or time.monotonic()>=until or baseline_locked(Path(cfg['baselineLock']))):
            return base if is_switch else None,report if want_routes else None,[]
        base['seriesKey']=d['seriesKey']
        report['seriesKey']=d['seriesKey']
        client=Reader(t['ip'],credential,timeout=1.3,deadline=min(until,begin+(25 if ident in large else 10)))
        observed=[]
        if want_routes:
            try:
                observed,report['status']=routes(client,d,scope)
                report.update(count=len(observed),seenAt=now())
            except (OSError,ReadError,ValueError):
                report['status']='unavailable'
        if want_routes and '核心' not in t.get('role','') and time.monotonic()<client.deadline:
            try:
                report['networks']=dict(gateway_networks(client),at=now())
            except (OSError,ReadError,ValueError):
                report['networks']=dict(rows=[],status='unavailable')
        if is_switch:
            try:
                base['seenAt']=now()
                base.update(collect(client,d))
                base['elapsedMs']=round((time.monotonic()-begin)*1000)
            except (OSError,ReadError,ValueError,TypeError):
                base['status']='unavailable'
        return base if is_switch else None, report if want_routes else None, observed

    with ThreadPoolExecutor(max_workers=4) as pool:
        samples=list(pool.map(poll,registered_targets))
    return dict(schema=1,startedAt=initial,generatedAt=now(),coverage=[a for a,b,c in samples if a],
                routeStatus=[b for a,b,c in samples if b],routes=[x for a,b,c in samples for x in c])


def main():
    os.umask(0o077)
    cfg=read(HERE/'site.json')
    root=HERE/'metrics-state'
    with (HERE/'collection.lock').open('rb') as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            print('paths deferred for existing poll')
            return
        clock=datetime.now()
        remaining=345-(clock.minute%10*60+clock.second)-6
        budget=min(schedule_window(clock)-5,remaining,90)
        if budget<30 or baseline_locked(Path(cfg['baselineLock'])):
            print('paths deferred for existing schedule')
            return
        result=snapshot(cfg,read(root/'previous.json'),read(Path(cfg['output'])),budget)
        publish(root/'paths.json',result,0o600)
        print('paths published',len(result['coverage']),len(result['routes']),result['generatedAt'])


if __name__=='__main__':
    main()
