#!/usr/bin/env python3
"""Small, deadline-bound GET batches for registered backbone counters only."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
import fcntl
import os
import shutil
import sqlite3
import time

from collect_relations import baseline_locked, now, publish, read, registered
from evidence import managed_id
from metric_math import interface_rates
from snmp_read import Reader, ReadError, text_value
import trends
import quality

HERE=Path(__file__).resolve().parent
IFX='1.3.6.1.2.1.31.1.1.1.'
COLUMNS=(IFX+'6.', IFX+'10.', IFX+'19.', '1.3.6.1.2.1.2.2.1.8.', IFX+'1.', IFX+'15.')


def targets(cfg, inventory, now_ts, previous=None, scope=None):
    # Never take target addresses from the topology, browser or a public feed.
    result=[]
    for t in (registered(cfg['infraTargets']) if scope is None else scope):
        if not any(role in t.get('role','') for role in ('核心交换机','汇聚交换机')):
            continue
        d=inventory.get(managed_id(t))
        if not d or not d.get('seenAt') or not d.get('seriesKey') or d.get('address')!=t['ip']:
            continue
        if not 0<=now_ts-datetime.fromisoformat(d['seenAt']).timestamp()<=1800:
            continue
        tracked=(previous or {}).get(d['seriesKey'],{})
        ports=[p for p in d['interfaces']['rows'] if p.get('type') in (6,117,161) and
               (p.get('oper')==1 or (p.get('admin')==1 and p.get('seriesKey') in tracked))
               and p.get('seriesKey') and p['index'].isdigit()]
        if ports:
            result.append((t['ip'],d['id'],d['seriesKey'],ports[:256]))
    return sorted(result,key=lambda t:-len(t[3]))


def derive(meta, values, boot, stamp, prev):
    rx,tx,discontinuity,status,name,speed=values
    if text_value(name)!=meta['name'] or not isinstance(boot,(float,int)) or discontinuity is None:
        return None
    current=dict(inOctets=rx,outOctets=tx,discontinuity=discontinuity,oper=status,
                 speedMbps=speed or None,uptime=boot,stamp=stamp,index=meta['index'],key=meta['seriesKey'])
    seconds=stamp-prev['stamp'] if prev else None
    # Compare two real, monotone 64-bit readings across at most one explicitly missed batch.
    # This never creates an observation for the missing time or a link-state transition.
    recovered=bool(prev and prev.get('missed') and prev.get('admin')==1 and meta.get('admin')==1
                   and prev.get('key')==meta['seriesKey'] and prev.get('index')==meta['index']
                   and prev.get('discontinuity')==discontinuity and 40<=seconds<=80)
    planned=prev and not prev.get('missed') and quality.scheduled_span(prev['stamp'],stamp)
    if (not prev or (prev.get('missed') and not recovered) or not 10<=seconds<=(80 if recovered else 65 if planned else 50)
        or prev.get('oper')!=1 or status!=1 or
        prev.get('speedMbps')!=speed or not speed or boot<=prev['uptime'] or
        abs(boot-prev['uptime']-seconds)>5):
        prev=None
    interface_rates(prev,current,seconds)
    current['recovered']=bool(recovered and current['rxBps'] is not None and current['txBps'] is not None)
    if recovered and not current['recovered']:
        current['rxBps']=current['txBps']=None
    return current


def saved_counters(state,previous,jobs):
    # Private counter anchors only. Never publish a retained sample as fresh.
    out={dev:dict(rows) for dev,rows in state.items()}
    for _,_,dev,ports in jobs:
        for p in ports:
            k=p['seriesKey']
            old=previous.get(dev,{}).get(k)
            if (k not in out[dev] and old and not old.get('missed') and old.get('oper')==1
                    and old.get('admin')==1 and old.get('discontinuity') is not None):
                out[dev][k]=dict(old, missed=True)
    return out


def read_device(target,credential,last,deadline,progress=None):
    ip,identifier,device,ports=target
    reader=Reader(ip,credential,timeout=.9,deadline=min(deadline,time.monotonic()+6))
    readings={}
    if progress is not None:
        progress['attempted']=0
    errors=[]
    retries=0
    for i in range(0,len(ports),5):
        if time.monotonic() >= reader.deadline:
            break
        batch=ports[i:i+5]
        if progress is not None:
            progress['attempted']+=len(batch)
        oids=['1.3.6.1.2.1.1.3.0']+[root+p['index'] for p in batch for root in COLUMNS]
        # Retry just the failed batch once per device, never replay the whole poll.
        reader.timeout=.9
        values=None
        while True:
            try:
                start=time.time()
                values=[v for _,v in reader.request(oids)]
                stamp=round((time.time()+start)/2,3)
                break
            except ReadError as exc:
                reason='应答超时或未通过校验' if str(exc)=='no validated response' else '设备请求错误'
                errors.append('第%d批 %s（端口索引 %s）'%(1+i//5,reason,','.join(p['index'] for p in batch)))
                if (str(exc)!='no validated response' or retries or
                        reader.deadline-time.monotonic()<1.25):
                    break
                retries+=1
                reader.timeout=1.25
        # Leave a gap for this batch. A failed group must not starve later ports.
        if values is None:
            continue
        for k,p in enumerate(batch):
            pos=1+k*len(COLUMNS)
            item=derive(p,values[pos:pos+len(COLUMNS)],values[0],stamp,
                        last.get(device,{}).get(p['seriesKey']))
            if item:
                item['admin']=p.get('admin')
                if item['oper']==2:
                    try:
                        item['admin']=reader.get('1.3.6.1.2.1.2.2.1.7.'+p['index'])
                    except ReadError:
                        item['admin']=None
                        errors.append('未取得管理状态 '+p['index'])
                readings[p['seriesKey']]=item
    if progress is not None:
        progress.update(expected=len(ports),retries=retries,errors=errors)
    return identifier,device,readings,len(ports),retries


def run():
    os.umask(0o077)
    root=HERE/'metrics-state'
    cfg=read(HERE/'site.json')
    with (root/'fast.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if baseline_locked(Path(cfg['baselineLock'])):
            quality.skipped(root,'fast','基线巡检占用窗口')
            print('yield to baseline')
            return
        started=time.monotonic()
        inventory=read(root/'previous.json',{})
        scope=[t for t in registered(cfg['infraTargets']) if quality.backbone(t)]
        last=read(root/'fast-state.json',{})
        jobs=targets(cfg,inventory,time.time(),last,scope)
        credential=Path(cfg['credentialFile']).read_text().rstrip('\r\n')
        counts={t[1]:{} for t in jobs}
        def measured(t):
            t0=time.monotonic()
            result=read_device(t,credential,last,started+8,counts[t[1]])
            counts[t[1]]['elapsedMs']=round(1000*(time.monotonic()-t0))
            return result
        with ThreadPoolExecutor(max_workers=3) as pool:
            results=list(pool.map(measured,jobs))
        state={}
        devices=[]
        samples=[]
        expected=0
        for ident,device,rows,count,retries in results:
            expected+=count
            state[device]=rows
            points=[]
            for key,p in rows.items():
                at=round(p['stamp'])
                points.append(dict(at=at,**{k:p[k] for k in ('index','key','oper','admin','speedMbps','rxBps','txBps','intervalSeconds','recovered')}))
                rates=[round(p[k]) if p[k] is not None else None for k in ('rxBps','txBps')]
                samples.append(('uplink',device,key,at,[*rates,p['oper'],p['speedMbps'],p['intervalSeconds']]))
            tried=counts[ident]['attempted']
            devices.append(dict(id=ident,seriesKey=device,expected=count,retries=retries,ports=points,
                                failed=tried-len(points),skipped=count-tried))
        free=shutil.disk_usage(root).free
        publish(root/'fast-state.json',saved_counters(state,last,jobs),0o600)
        valid=sum(s[4][0] is not None and s[4][1] is not None for s in samples)
        status=dict(generatedAt=now(),period=30,expected=expected,read=len(samples),valid=valid,
                    freeGiB=round(free/2**30,2),devices=devices,
                    recovered=sum(p['recovered'] for d in devices for p in d['ports']),
                    failed=sum(d['failed'] for d in devices),skipped=sum(d['skipped'] for d in devices))
        publish(root/'fast.json',status,0o600)
        if free>5*2**30 and samples:
            with closing(sqlite3.connect(root/'metrics.sqlite3',timeout=3)) as db,db:
                db.execute('PRAGMA journal_mode=WAL')
                db.execute('BEGIN IMMEDIATE')
                trends.record(db,samples)
        quality.fast_run(root,inventory,last,state,counts,[(managed_id(t),t['n']) for t in scope],
                         time.monotonic()-started,free<=5*2**30)
        print('core/aggregation devices=%d expected=%d read=%d valid=%d elapsed=%.2f retries=%d' %
              (len(devices),expected,len(samples),valid,time.monotonic()-started,sum(d["retries"] for d in devices)))


if __name__=='__main__':
    run()
