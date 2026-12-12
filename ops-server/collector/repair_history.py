#!/usr/bin/env python3
"""Repair only values identified by the original JSON. Caller must supply a verified backup."""
import argparse
import datetime
import fcntl
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path


IDENTITY = {'device_id':'id', 'port_set':'portSet', 'quality':'quality', 'uptime_at':'uptimeAt'}


class RepairConflict(ValueError):
    """A compact report for operators. Never guess between equivalent candidates."""
    def __init__(self, sid, name, rows, matches, fields):
        self.report = dict(error='ambiguous metric' if matches else 'no matching metric',
                           snapshot=sid, device=name, fields=list(fields),
                           candidates=[r['rowid'] for r in rows],
                           matches=[r['rowid'] for r in matches])
        super().__init__(json.dumps(self.report, ensure_ascii=False))


def repair(db, data):
    db.row_factory=sqlite3.Row
    db.execute('BEGIN IMMEDIATE')
    try:
        return repair_transaction(db, data)
    except Exception:
        db.rollback()
        raise


def repair_transaction(db, data):
    db.execute('CREATE TABLE IF NOT EXISTS metric_audit(snap_id INT, original_rowid INT, original_json TEXT)')
    db.execute('CREATE TABLE IF NOT EXISTS event_audit(id INTEGER PRIMARY KEY, original_json TEXT, reason TEXT)')
    conflicts=db.execute('SELECT snap_id,n FROM metrics GROUP BY snap_id,n HAVING count(*)>1').fetchall()
    removed=0
    cache={}
    for sid,name in conflicts:
        if sid not in cache:
            s=db.execute('SELECT p,ts FROM snapshots WHERE id=?',(sid,)).fetchone()
            doc=json.loads((data/s['p']).read_text(encoding='utf-8'))
            unique={d['n']:d for d in doc['devices']}
            if len(unique)!=len(doc['devices']) or doc['ts']!=s['ts']:
                raise ValueError('ambiguous original snapshot')
            cache[sid]=unique
        original=cache[sid].get(name)
        rows=db.execute('SELECT rowid,* FROM metrics WHERE snap_id=? AND n=? ORDER BY rowid',(sid,name)).fetchall()
        if original is None:
            raise RepairConflict(sid,name,rows,[],[])
        # Old copies can lack the newer columns, and old JSON may omit some
        # fields. Compare every identifier that is present on both sides.
        fields={k:original.get(k) for k in
                ('model','area','role','up_s','ports','port_up','err_in','err_out')}
        fields['alive']=original.get('on')
        fields.update((column,original[key]) for column,key in IDENTITY.items()
                      if column in rows[0].keys() and key in original)
        matches=[r for r in rows if all(r[k]==v for k,v in fields.items())
                 and json.loads(r['top'])==original.get('top',[])]
        if len(matches)!=1:
            raise RepairConflict(sid,name,rows,matches,fields)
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
    try:
        print(json.dumps(run(p.parse_args().base)))
    except RepairConflict as exc:
        print(json.dumps(exc.report,ensure_ascii=False),file=sys.stderr)
        raise SystemExit(2)
