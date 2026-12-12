"""Read-only projections. Old logs are not evidence of successful individual devices."""
from collections import defaultdict
import json
import sqlite3
from quality import PERIOD, TITLES, epoch, scheduled_span


def source_summary(key, samples, start, end, warning=None):
    period=PERIOD[key]
    n=len(samples)
    good=sum(r['disposition']=='ok' for r in samples)
    skipped=sum(r['disposition']=='skipped' for r in samples)
    # Include the period before the first sample only when the job already had history.
    last=samples[-1] if n else {}
    buckets=[dict(at=start+i*(end-start)//24,good=0,bad=0,skipped=0) for i in range(24)]
    def bucket(at):
        return buckets[min(23,max(0,(at-start)*24//(end-start)))]
    for r in samples:
        bucket(r['at'])[{'ok':'good','partial':'bad','skipped':'skipped'}[r['disposition']]]+=1
    missing=0
    for a,b in zip(samples,samples[1:]):
        gap=b['at']-a['at']
        if key=='fast' and (gap<=50 or scheduled_span(a['at'],b['at'])):
            continue
        for i in range(1,max(1,round(gap/period))):
            bucket(a['at']+period*i)['bad']+=1
            missing+=1
    if last:
        # Grace period for oneshot jobs still collecting. Never backfill a missing slot as "down".
        due=last['at']+period
        if key=='fast' and 449<=last['at']%3600<=459:
            due=last['at']//3600*3600+506
        while due+(21 if key=='fast' else period*.6) < end:
            missing+=1
            bucket(due)['bad']+=1
            due+=period
    return dict(key=key,title=TITLES[key],period=period,runs=n,good=good,partial=n-skipped-good,
                skipped=skipped,missing=missing,rate=round(good*100/(n+missing),2) if n+missing else None,
                last=last.get('at'),elapsed=last.get('elapsed'),lastExpected=last.get('expected'),
                lastReceived=last.get('received'),historyFrom=samples[0]['at'] if samples else None,
                valid=last.get('valid'),down=last.get('down'),warm=last.get('warm'),buckets=buckets,warning=warning)


def issue(source,at,ident,name,reason,ms=None,failed=0,skipped=0,retries=0):
    return dict(source=source,at=at,id=ident,name=name,reason=reason,elapsedMs=ms,
                failed=failed,skipped=skipped,retries=retries)


def supplement_baseline(series, index, start, end):
    # Before the detailed job copies per-device results, show the published latest round.
    last=series[-1]['at'] if series else 0
    for rec in (index or {}).get('snapshots',[]):
        at=epoch(rec.get('ts'))
        if last<at<=end and at>=start and rec.get('total') and rec.get('online') is not None:
            series.append(dict(at=at,expected=rec['total'],received=rec['online'],
                          disposition='ok' if rec['total']==rec['online'] else 'partial'))


def live_ports(telemetry,fast,relations,end):
    ports={}
    for d in telemetry.get('devices',[]):
        for p in d.get('interfaces',{}).get('rows',[]):
            if d.get('retained'):continue
            ports[d.get('seriesKey'),p.get('seriesKey')]=(epoch(d.get('seenAt')),p.get('oper'),p.get('admin'),1200)
    for d in fast.get('devices',[]):
        for p in d.get('ports',[]):
            key=d.get('seriesKey'),p.get('key')
            if (p.get('at') or 0)>ports.get(key,(0,))[0] and end-p['at']<=75:
                ports[key]=(p['at'],p.get('oper'),p.get('admin'),75)
    nodes={n['id']:n.get('name') for n in relations.get('nodes',[])}
    peers=defaultdict(set)
    if relations.get('attempt',{}).get('status') in ('completed','partial'):
        for e in relations.get('edges',[]):
            if e.get('kind')!='lldp' or not e.get('current') or not 0<=end-epoch(e.get('seenAt'))<=3900:
                continue
            for a,b in [('a','b'),('b','a')]:
                if nodes.get(e[b]):
                    peers[e[a],e[a+'Port']].add(nodes[e[b]])
    return ports,peers


def links(db,start,end,telemetry,fast,relations):
    ports,peers=live_ports(telemetry,fast,relations,end)
    result={}
    for r in db.execute('SELECT * FROM qc_links WHERE at BETWEEN ? AND ? ORDER BY at',(start,end)):
        key=(r['device'],r['port'])
        row=result.setdefault(key,dict(id=r['id'],name=r['name'],port=r['label'],source=r['source'],
              peer='',down=0,up=0,lastDown=None,lastUp=None,events=[]))
        row[r['kind']]+=1
        row['lastDown' if r['kind']=='down' else 'lastUp']=r['at']
        row['events'].append(dict(at=r['at'],kind=r['kind'],legacy=bool(r['legacy'])))
    for key,row in result.items():
        neighbours=peers[row['id'],row['port']] if key in ports else set()
        seen,oper,admin,ttl=ports.get(key,(0,None,None,0))
        state='unknown'
        if 0<=end-seen<=ttl:
            if admin==2:state='disabled'
            elif oper==1:state='up'
            elif oper==2:state='down'
        row.update(seenAt=seen or None,state=state,frequent=row['down']>=2,
                   peer=next(iter(neighbours)) if len(neighbours)==1 else '')
        row['events']=row['events'][-150:]
    return sorted(result.values(),key=lambda r:(-r['down'],-(r['lastDown'] or 0)))


def summary(db,base,telemetry,fast,relations,end,hours):
    if hours not in (2,24,168):raise ValueError('unsupported range')
    start=end-3600*hours
    db.row_factory=sqlite3.Row
    devices=[];issues=[];series=defaultdict(list);position=None;events=[]
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='qc_runs'").fetchone():
        for r in db.execute('SELECT * FROM qc_runs WHERE at BETWEEN ? AND ? ORDER BY at',(start,end)):
            series[r['source']].append(dict(r))
            if r['position']:
                position=json.loads(r['position'])
            if r['reason']:
                issues.append(issue(r['source'],r['at'],'','整轮',r['reason'],
                      None if r['elapsed'] is None else round(1000*r['elapsed']),max(0,r['expected']-r['received'])))
        stats=db.execute("""SELECT source,id,max(name) AS name,count(*) AS runs,
           sum(status NOT IN ('ok','skipped')) AS bad,sum(status='skipped') AS skipped,
           round(avg(elapsed),1) AS meanMs,max(elapsed) AS maxMs,max(at) AS last,
           max(case when status!='ok' then at end) AS lastBad
           FROM qc_devices WHERE at BETWEEN ? AND ? GROUP BY source,id""",(start,end))
        devices=[dict(r,reason='') for r in stats]
        for d in devices:
            if d['lastBad']:
                d['reason']=db.execute('SELECT reason FROM qc_devices WHERE source=? AND at=? AND id=?',
                                       (d['source'],d['lastBad'],d['id'])).fetchone()[0]
        for r in db.execute("""SELECT * FROM qc_devices WHERE at BETWEEN ? AND ?
                AND (status!='ok' OR retries>0 OR reason!='') ORDER BY at DESC LIMIT 500""",(start,end)):
            issues.append(issue(r['source'],r['at'],r['id'],r['name'],r['reason'] or r['status'],
                                r['elapsed'],r['failed'],r['skipped'],r['retries']))
        events=links(db,start,end,telemetry,fast,relations)
    supplement_baseline(series['baseline'],base,start,end)
    warn=None if series['baseline'] else '未能读取基础历史'
    sources=[source_summary(k,series[k],start,end,warn if k=='baseline' else None) for k in PERIOD]
    issues.sort(key=lambda i:-i['at'])
    return dict(at=end,hours=hours,sources=sources,devices=devices,issues=issues[:500],links=events,position=position)
