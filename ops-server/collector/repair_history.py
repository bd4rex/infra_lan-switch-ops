#!/usr/bin/env python3
"""Repair only values identified by the original JSON. Caller must supply a verified backup."""
import argparse
import datetime
import fcntl
import json
import sqlite3
from contextlib import closing
from pathlib import Path


def repair(db, data):
    db.row_factory=sqlite3.Row
    db.execute('BEGIN IMMEDIATE')
    db.execute('CREATE TABLE IF NOT EXISTS metric_audit(snap_id INT, original_rowid INT, original_json TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS event_audit(id INTEGER PRIMARY KEY, original_json TEXT, reason TEXT)')
    conflicts=db.execute('SELECT snap_id,n FROM metrics GROUP BY snap_id,n HAVING count(*)>1').fetchall()
    removed=0
    cache={}
    for sid,name in conflicts:
        if sid not in cache:
            s=db.execute('SELECT p,ts FROM snapshots WHERE id=?',(sid,)).fetchone()
            doc=json.loads((data/s['p']).read_text())
            unique={d['n']:d for d in doc['devices']}
            if len(unique)!=len(doc['devices']) or doc['ts']!=s['ts']:
                raise ValueError('ambiguous original snapshot')
            cache[sid]=unique
        original=cache[sid][name]
        rows=db.execute('SELECT rowid,* FROM metrics WHERE snap_id=? AND n=? ORDER BY rowid',(sid,name)).fetchall()
        matches=[r for r in rows if all(r[k]==original.get('on' if k=='alive' else k) for k in
            ('model','area','role','alive','up_s','ports','port_up','err_in','err_out')) and json.loads(r['top'])==original.get('top',[])]
        if not matches:
            raise ValueError('original data cannot select a matching metric')
        for r in rows:
            if r['rowid']!=matches[0]['rowid']:
                db.execute('INSERT INTO metric_audit VALUES (?,?,?)',(sid,r['rowid'],json.dumps(dict(r),ensure_ascii=False)))
                db.execute('DELETE FROM metrics WHERE rowid=?',(r['rowid'],))
                removed+=1
    db.execute('CREATE UNIQUE INDEX IF NOT EXISTS one_metric ON metrics(snap_id,n)')
    if db.execute('SELECT count(*) FROM snapshots s WHERE total<>(SELECT count(*) FROM metrics m WHERE m.snap_id=s.id)').fetchone()[0]:
        raise ValueError('snapshot membership differs after repair')
    flagged=0
    for e in db.execute("""SELECT e.*,s.ts AS prior,a.alive AS old_alive,b.alive AS new_alive,
             a.up_s AS old_up,b.up_s AS new_up,a.ports AS old_ports,b.ports AS new_ports,
             a.err_in AS oi,a.err_out AS oo,b.err_in AS ni,b.err_out AS no
          FROM events e JOIN snapshots s ON s.id=(SELECT max(id) FROM snapshots WHERE id<e.snap_id)
          JOIN metrics a ON a.snap_id=s.id AND a.n=e.device
          JOIN metrics b ON b.snap_id=e.snap_id AND b.n=e.device
          WHERE e.type IN ('新增错误','平台计数','端口down')""").fetchall():
        gap=(datetime.datetime.fromisoformat(e['ts'])-datetime.datetime.fromisoformat(e['prior'])).total_seconds()
        if not e['old_alive'] or not e['new_alive'] or not 0<gap<=900 or e['old_up'] is None or e['new_up'] is None or e['new_up']<e['old_up'] or e['old_ports']!=e['new_ports']:
            reason='离线、重启、采样间隔或端口范围不可比'
        elif e['type']!='端口down' and (None in (e['oi'],e['ni'],e['oo'],e['no']) or e['ni']<e['oi'] or e['no']<e['oo']):
            reason='字段缺测或计数回落'
        else:
            continue
        raw=dict(e)
        db.execute('INSERT OR IGNORE INTO event_audit VALUES(?,?,?)',(e['id'],json.dumps(raw,ensure_ascii=False),reason))
        db.execute("UPDATE events SET type='历史不可比',detail=? WHERE id=?",(reason+' · 原始记录见审计表',e['id']))
        flagged+=1
    db.execute("UPDATE events SET type='活跃口数下降' WHERE type='端口down'")
    return dict(archived=removed,invalid_events=flagged)


def run(base):
    with (base/'collector/.inspect.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        with closing(sqlite3.connect(base/'data/ops.db')) as db, db:
            return repair(db,base/'data')


if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--base',type=Path,required=True)
    print(json.dumps(run(p.parse_args().base)))
