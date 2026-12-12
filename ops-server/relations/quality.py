"""Bounded operational receipts and observed link transitions. No client identifiers."""
from collections import defaultdict
from contextlib import closing
from datetime import datetime
from pathlib import Path
import json
import sqlite3
import time

PERIOD = {'fast':30, 'metrics':600, 'access':600, 'baseline':600, 'relations':1800}
TITLES = {'fast':'主干速率', 'metrics':'详细采集', 'access':'接入交换机', 'baseline':'基础巡检', 'relations':'邻居与转发'}
TTL = 7 * 86400


def epoch(value):
    if type(value) in (int, float):
        return int(value)
    try:
        return int(datetime.fromisoformat(value).timestamp())
    except (ValueError, TypeError, OverflowError):
        return 0


def init(db):
    db.execute('''CREATE TABLE IF NOT EXISTS qc_runs(
        source TEXT, at INTEGER, expected INTEGER, received INTEGER, elapsed REAL,
        disposition TEXT, reason TEXT, valid INTEGER, down INTEGER, warm INTEGER,
        position TEXT, PRIMARY KEY(source,at)) WITHOUT ROWID''')
    db.execute('''CREATE TABLE IF NOT EXISTS qc_devices(
        source TEXT, at INTEGER, id TEXT, name TEXT, status TEXT, elapsed INTEGER,
        reason TEXT, failed INTEGER, skipped INTEGER, retries INTEGER,
        PRIMARY KEY(source,at,id)) WITHOUT ROWID''')
    db.execute('''CREATE TABLE IF NOT EXISTS qc_links(
        at INTEGER, device TEXT, port TEXT, source TEXT, id TEXT, name TEXT,
        label TEXT, kind TEXT, legacy INTEGER, PRIMARY KEY(at,device,port,source)) WITHOUT ROWID''')


def receipt(ident,name,status='ok',elapsed=None,reason='',failed=0,skipped=0,retries=0):
    return (ident,name,status,elapsed,str(reason)[:350],failed,skipped,retries)


def scheduled_span(before,after):
    # Only extend the normal comparison for the planned 07:30 -> 08:26 pair.
    # Permit the 8s collector budget and 1s timer tolerance at either endpoint.
    return (before is not None and after is not None and 0<after-before<=65
            and 449<=before%3600<=459 and 505<=after%3600<=515)


def transition(source,ident,name,device,key,label,old,new,legacy=False):
    # A missing poll, admin change, replacement or device restart breaks continuity.
    if not old or not new or not key or not device or old.get('missed'):
        return None
    at=epoch(new.get('stamp'))
    elapsed=at-epoch(old.get('stamp'))
    planned=source=='fast' and not legacy and scheduled_span(epoch(old.get('stamp')),at)
    if not planned and not 0<elapsed<=(50 if source=='fast' else 900):
        return None
    if not legacy and (old.get('admin')!=1 or new.get('admin')!=1):
        return None
    if not legacy:
        if not all(type(v.get('uptime')) in (int,float) for v in (old,new)):
            return None
        if abs(new['uptime']-old['uptime']-elapsed)>6:
            return None
    kind={(1,2):'down',(2,1):'up'}.get((old.get('oper'),new.get('oper')))
    if kind:
        return (at,device,key,source,ident,name,label,kind,int(legacy))


def store(db,source,at,expected,received,elapsed,devices=(),events=(),reason='',skipped=False,
          valid=None,down=None,warm=None,position=None):
    if source not in PERIOD or not at:
        raise ValueError('unknown sampling source or time')
    outcome='skipped' if skipped else 'ok' if expected and received==expected and not reason else 'partial'
    db.execute('INSERT OR IGNORE INTO qc_runs VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        (source,at,expected,received,elapsed,outcome,reason[:350],valid,down,warm,
         json.dumps(position,ensure_ascii=False) if position is not None else None))
    db.executemany('INSERT OR IGNORE INTO qc_devices VALUES(?,?,?,?,?,?,?,?,?,?)',
                   [(source,at,*row) for row in devices])
    db.executemany('INSERT OR IGNORE INTO qc_links VALUES(?,?,?,?,?,?,?,?,?)',(r for r in events if r))


def record(root,source,at,*args,**kwargs):
    # The diagnostic channel must not take the normal poll or counters down.
    try:
        with closing(sqlite3.connect(Path(root)/'metrics.sqlite3',timeout=2)) as db,db:
            init(db)
            store(db,source,at,*args,**kwargs)
            cutoff=int(time.time())-TTL
            for table in ('qc_runs','qc_devices'):
                db.execute('DELETE FROM '+table+' WHERE source=? AND at<?',(source,cutoff))
            db.execute('DELETE FROM qc_links WHERE at<?',(cutoff,))
    except (sqlite3.Error,ValueError,OSError) as exc:
        print('quality write failed',source,type(exc).__name__)


def skipped(root,source,reason):
    record(root,source,int(time.time()),0,0,0,reason=reason,skipped=True)


def access_run(root,report,elapsed):
    rows=[]
    for d in report['sources']:
        ok=d['status']=='complete'
        rows.append(receipt(d['id'],d['name'],'ok' if ok else 'partial',d.get('elapsedMs'),
                            d.get('reason') or '',failed=int(not ok)))
    record(root,'access',epoch(report['generatedAt']),report['expected'],report['complete'],elapsed,rows)


def relation_run(root,model):
    rows=[]
    for d in model['sources']:
        reasons=[k+' '+d[k] for k in ('lldp','fdb') if d.get(k) in ('limited','partial','deferred','unavailable')]
        rows.append(receipt(d['id'],d['name'],'partial' if reasons else 'ok',reason=' / '.join(reasons),failed=int(bool(reasons))))
    at=epoch(model.get('finishedAt'))
    record(root,'relations',at,len(rows),sum(r[2]=='ok' for r in rows),
           max(0,at-epoch(model.get('observedAt'))),rows)


def metric_run(root,devices,previous,elapsed,position):
    rows=[]
    events=[]
    for d in devices:
        ok=d.get('status')=='complete' and not d.get('retained')
        reason=[]
        if not ok:
            if d.get('retained') or d['status'] in ('deferred','unavailable'):
                reason.append('未取得本次数据' if d.get('status')!='deferred' else '超时或让行')
            else:
                if d.get('interfaces',{}).get('status')!='complete':
                    reason.append('接口表')
                reason.extend(k for k,t in d.get('tables',{}).items() if t.get('status') not in ('complete','empty-or-unsupported'))
                reason.extend(d.get('unread',[]))
        rows.append(receipt(d['id'],d['name'],'ok' if ok else d['status'],d.get('elapsedMs'),
                            '、'.join(reason) or ('' if ok else '字段不完整'),int(not ok)))
        if d.get('retained') or not d.get('seriesKey') or backbone(d):
            continue
        old=previous.get(d['id'],{})
        if old.get('retained') or old.get('seriesKey')!=d['seriesKey']:
            continue
        prior={p.get('seriesKey'):p for p in old.get('interfaces',{}).get('rows',[])}
        for p in d.get('interfaces',{}).get('rows',[]):
            if p.get('type') not in (6,117,161):
                continue
            k=p.get('seriesKey')
            prev=prior.get(k)
            if not prev or prev.get('oper')==p.get('oper'):
                continue
            events.append(transition('metrics',d['id'],d['name'],d['seriesKey'],k,p['name'],
                dict(prev,stamp=old.get('seenAt'),uptime=old.get('uptime')),
                dict(p,stamp=d.get('seenAt'),uptime=d.get('uptime'))))
    record(root,'metrics',int(time.time()),len(rows),sum(item[2]=='ok' for item in rows),elapsed,
           rows,events,position=position,reason='位置历史写入失败' if position is None else '')


def backbone(d):
    return any(tag in (d.get('role') or '') for tag in ('核心交换机','汇聚交换机'))


def fast_run(root,inventory,last,state,counts,registered_devices,elapsed,lowspace):
    rows=[]
    events=[]
    expected=received=valid=down=0
    for ident,name in registered_devices:
        d=inventory.get(ident,{})
        device=d.get('seriesKey')
        stats=counts.get(ident)
        if stats is None:
            rows.append(receipt(ident,name,'skipped',reason='缺少有效端口清单',skipped=1))
            continue
        n=stats['expected']
        current=state.get(device,{})
        before=last.get(device,{})
        tried=stats['attempted']
        expected+=n
        missed=n-len(current)
        reason=' · '.join(stats.get('errors',[]))
        recovered=sum(bool(p.get('recovered')) for p in current.values())
        if recovered:
            reason+=' · '+str(recovered)+' 口跨一次缺测，按两次实读间隔计算平均速率'
        if tried<n:
            reason+=' · 截止前未尝试 '+str(n-tried)+' 口'
        rows.append(receipt(ident,name,'partial' if missed else 'ok',stats.get('elapsedMs'),
                            reason.strip(' ·') or ('接口身份或计数无效' if missed else ''),
                            tried-len(current),n-tried,stats.get('retries',0)))
        received+=len(current)
        labels={p.get('seriesKey'):p['name'] for p in d.get('interfaces',{}).get('rows',[])}
        for k,point in current.items():
            valid+=int(point.get('rxBps') is not None and point.get('txBps') is not None)
            down+=int(point.get('oper')==2)
            events.append(transition('fast',ident,name,device,k,labels.get(k,point['index']),before.get(k),point))
    reasons=[]
    if len(counts)<len(registered_devices):
        reasons.append('部分设备未进入快采')
    if lowspace:
        reasons.append('趋势空间不足')
    record(root,'fast',int(time.time()),expected,received,elapsed,rows,events,'、'.join(reasons),
           valid=valid,down=down,warm=max(0,received-valid-down))

def baseline_runs(root, path, now=None):
    """Copy new poll receipts with the collector's own permissions, never grant web writes."""
    now=int(time.time() if now is None else now)
    if not path.is_file():
        return
    try:
        with closing(sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True,timeout=2)) as src, \
             closing(sqlite3.connect(root/'metrics.sqlite3',timeout=3)) as db:
            init(db)
            last=db.execute("SELECT max(at) FROM qc_runs WHERE source='baseline'").fetchone()[0]
            cutoff=datetime.fromtimestamp(max(last or 0,now-TTL)).astimezone().isoformat(timespec='seconds')
            for sid,stamp,total,online,elapsed in src.execute(
                    'SELECT id,ts,total,online,elapsed FROM snapshots WHERE ts>? ORDER BY id',(cutoff,)):
                at=epoch(stamp)
                if not at or at>now:
                    continue
                devices=[]
                for ident,name,alive in src.execute('SELECT device_id,n,alive FROM metrics WHERE snap_id=?',(sid,)):
                    devices.append(receipt(ident or 'legacy:'+name,name,'ok' if alive==1 else 'unavailable',
                                 reason='' if alive==1 else '未应答',failed=int(alive!=1)))
                with db:
                    store(db,'baseline',at,total,online,elapsed,devices)
            with db:
                for table in ('qc_runs','qc_devices'):
                    db.execute("DELETE FROM "+table+" WHERE source='baseline' AND at<?",(now-TTL,))
    except (OSError,sqlite3.Error,ValueError) as exc:
        print('quality baseline failed',type(exc).__name__)
