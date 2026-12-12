"""Optional one-time import of existing local service summaries, without polling devices."""
import argparse
import json
import re
import sqlite3
import subprocess
import time
from contextlib import closing
from pathlib import Path

import quality
from trends import unpack


def parse(source,msg,at):
    """Only accept a collector's machine-readable summary, never a free-form message."""
    if source=='fast':
        m=re.fullmatch(r'core/aggregation devices=\d+ expected=(\d+) read=(\d+) valid=(\d+) elapsed=([0-9.]+)(?: retries=\d+)?',msg)
        if not m:
            return
        return dict(at=at,expected=int(m[1]),received=int(m[2]),valid=int(m[3]),elapsed=float(m[4]))
    if not msg.startswith('{'):
        return
    try:
        info=json.loads(msg)
        if source=='access':
            return dict(at=quality.epoch(info['generatedAt']),expected=info['expected'],received=info['complete'])
        if source=='metrics':
            return dict(at=at,expected=info['devices'],received=info['states']['complete'])
        if source=='relations':
            end=quality.epoch(info['finished'])
            total=info['counts']['managed']
            return dict(at=end,expected=total,received=total-info['coverage']['sourcesIncomplete'],
                        elapsed=end-quality.epoch(info['at']))
    except (ValueError,KeyError,TypeError):
        return


def summaries(db,source,rows,cutoff,until):
    latest=db.execute('SELECT min(at) FROM qc_runs WHERE source=?',(source,)).fetchone()[0]
    bound=min(latest-5,until) if latest else until
    for r in rows:
        if not r or not cutoff<=r['at']<=bound or not 0<=r['received']<=r['expected']:
            continue
        note='历史汇总未记录逐机原因' if r['received']!=r['expected'] else ''
        quality.store(db,source,r['at'],r['expected'],r['received'],r.get('elapsed'),reason=note,valid=r.get('valid'))


def recover_links(db,devices,start,end):
    """Retain the distinction between historical oper samples and admin-checked transitions."""
    events=[]
    for d in devices:
        if not quality.backbone(d) or not d.get('seriesKey'):
            continue
        for p in d.get('interfaces',{}).get('rows',[]):
            k=p.get('seriesKey')
            sid=db.execute("SELECT id FROM signals WHERE kind='uplink' AND device=? AND port=?",(d['seriesKey'],k)).fetchone()
            if not sid:
                continue
            prev=None
            for (blob,) in db.execute('SELECT payload FROM detail_blocks WHERE id=? AND start BETWEEN ? AND ? ORDER BY start',
                                      (sid[0],start//1200*1200,end)):
                for at,_,_,oper,*_ in unpack(blob):
                    if not start<=at<=end:
                        continue
                    point=dict(stamp=at,oper=oper)
                    change=quality.transition('fast',d['id'],d['name'],d['seriesKey'],k,p['name'],prev,point,legacy=True)
                    if change:events.append(change)
                    prev=point
    return events


def run(root,account,until):
    start=until-quality.TTL
    with closing(sqlite3.connect((root/'metrics.sqlite3').resolve().as_uri()+'?mode=rw',uri=True,timeout=5)) as db:
        with db:
            quality.init(db)
        for source,unit in [('fast','fast-links'),('metrics','metrics'),('access','access'),('relations','relations')]:
            data=subprocess.check_output(['journalctl','-u','ops-'+unit+'@'+account+'.service',
                '--since','@'+str(start),'--until','@'+str(until),'-o','json','--output-fields=MESSAGE','--no-pager'],text=True)
            entries=(json.loads(line) for line in data.splitlines() if line)
            with db:
                summaries(db,source,(parse(source,v['MESSAGE'],int(v['__REALTIME_TIMESTAMP'])//1000000) for v in entries),start,until)
        devices=json.loads((root/'previous.json').read_text()).values()
        events=recover_links(db,devices,start,until)
        with db:
            db.executemany('INSERT OR IGNORE INTO qc_links VALUES(?,?,?,?,?,?,?,?,?)',events)
        print(db.execute('SELECT source,count(*) FROM qc_runs GROUP BY source').fetchall(),len(events),'legacy link records')


if __name__=='__main__':
    import os
    parser=argparse.ArgumentParser()
    parser.add_argument('--account',required=True)
    parser.add_argument('--until',type=int,required=True,help='last second before instrumentation was installed')
    args=parser.parse_args()
    if not re.fullmatch(r'[a-z_][a-z_0-9-]*',args.account) or not time.time()-86400<=args.until<=time.time():
        parser.error('verify the service account and deployment timestamp')
    os.umask(0o077)
    run(Path(__file__).resolve().parent/'metrics-state',args.account,args.until)
