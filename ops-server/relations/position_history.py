"""Scoped observations only. No stored client MAC or IP, no assertion of a person's identity."""
from contextlib import closing
from datetime import datetime
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time

DAY=86400


def token(secret, value):
    mac=re.sub(r'[:.\-\s]','',str(value or '')).lower()
    if not re.fullmatch('[a-f0-9]{12}',mac) or int(mac,16)==0 or int(mac[:2],16)&1:
        raise ValueError('invalid station address')
    return hmac.new(secret,bytes.fromhex(mac),hashlib.sha256).digest()[:16]


def epoch(value):
    if not value:
        return 0
    try:
        return int(datetime.fromisoformat(value).timestamp())
    except (TypeError,ValueError):
        return 0


def wired(feed, candidates, identities, nodes, now):
    def fresh(at):
        return 0<=now-epoch(at)<=7200
    if not fresh(feed.get('generatedAt')):
        return
    names={r['id']:r.get('mac') for r in identities if r.get('mac')}
    seeds={r['key']:r for r in feed.get('devices',[])}
    for r in candidates:
        if r.get('locationStatus') != '唯一接入口线索' or r.get('identityConflict') or not names.get(r['id']):
            continue
        found=[]
        for loc in r.get('locations',[]):
            seed=seeds.get(loc.get('seed'),{})
            node=nodes.get(seed.get('nativeId'))
            if not node or not loc.get('accessHint') or not loc.get('port'):
                continue
            times=[]
            for name in ('netdisco','librenms'):
                report=loc.get('reports',{}).get(name)
                src=seed.get('sources',{}).get(name,{})
                if (src.get('pollStatus')=='ok' and not src.get('apiIssue') and fresh(report)
                        and fresh(src.get('observedAt')) and fresh(src.get('apiAt'))):
                    times.append(epoch(report))
            if len(times)==2 and abs(times[0]-times[1])<=600:
                found.append((max(times),node['name'],loc['port']))
        if len(found)==1:
            at,device,port=found[0]
            yield names[r['id']],at,'wired',r.get('scope') or 'default',device,port,'',r.get('vlan')


def observations(controllers,out,now):
    def read(rel):
        path=out/'relations'/rel
        return json.loads(path.read_text(encoding='utf8')) if path.is_file() else {}
    nodes={n['id']:n for n in read('other-devices.json').get('nodes',[])}
    for c in controllers:
        if c.get('retained') or c.get('status')!='complete':
            continue
        scope=nodes.get(c.get('id'),{}).get('scope') or 'default'
        for s in c.get('stations',[]):
            at=epoch(s.get('seenAt'))
            if (s.get('associated') is True and not s.get('retained') and s.get('apName')
                    and 0<=now-at<=1200):
                yield s.get('mac'),at,'wifi',scope,c['name'],s['apName'],s.get('ssid') or '',s.get('vlan')
    feed=read('provider-evidence.json')
    path=feed.get('detailPath') or ''
    if re.fullmatch(r'data/relations/providers/candidates-[a-f0-9]{20}\.json',path):
        candidates=read(path.removeprefix('data/relations/')).get('records',[])
        ids=read('endpoint-search.json')
        if feed.get('generatedAt')==ids.get('generatedAt') and ids.get('detailPath')==path:
            yield from wired(feed,candidates,ids.get('records',[]),nodes,now)


def save(db, samples, now):
    db.execute('PRAGMA secure_delete=ON')
    db.execute('CREATE TABLE IF NOT EXISTS salt(id INTEGER PRIMARY KEY,secret BLOB)')
    db.execute('INSERT OR IGNORE INTO salt VALUES(1,?)',(secrets.token_bytes(32),))
    secret=db.execute('SELECT secret FROM salt WHERE id=1').fetchone()[0]
    db.execute('CREATE TABLE IF NOT EXISTS fixes(k BLOB,kind TEXT,scope TEXT,at INTEGER,site TEXT,PRIMARY KEY(k,kind,scope,at)) WITHOUT ROWID')
    db.execute('CREATE INDEX IF NOT EXISTS fixes_age ON fixes(at)')
    db.execute('CREATE TABLE IF NOT EXISTS changes(k BLOB,kind TEXT,scope TEXT,first INTEGER,last INTEGER,site TEXT,PRIMARY KEY(k,kind,scope,first)) WITHOUT ROWID')
    db.execute('CREATE INDEX IF NOT EXISTS change_age ON changes(last)')
    db.execute('DELETE FROM fixes WHERE at<?',(now-7*DAY,))
    db.execute('DELETE FROM changes WHERE last<?',(now-90*DAY,))
    unique={}
    for mac,at,kind,scope,device,port,ssid,vlan in samples:
        try:
            k=token(secret,mac)
        except ValueError:
            continue
        if not 0<=now-at<=7200:
            continue
        location=json.dumps([str(device),str(port),str(ssid),str(vlan or '')],ensure_ascii=False)
        unique.setdefault((k,kind,scope),set()).add((at,location))
    for key,items in unique.items():
        if len(items)!=1:
            continue
        at,site=next(iter(items))
        last=db.execute('SELECT first,last,site FROM changes WHERE k=? AND kind=? AND scope=? ORDER BY first DESC LIMIT 1',key).fetchone()
        if last and at<=last[1]:
            continue
        db.execute('INSERT OR IGNORE INTO fixes VALUES(?,?,?,?,?)',(*key,at,site))
        if last and last[2]==site and at-last[1]<=(7200 if key[1]=='wired' else 1500):
            db.execute('UPDATE changes SET last=? WHERE k=? AND kind=? AND scope=? AND first=?',(at,*key,last[0]))
        else:
            db.execute('INSERT INTO changes VALUES(?,?,?,?,?,?)',(*key,at,at,site))


def capture(root,out,controllers):
    now=int(time.time())
    path=root/'positions.sqlite3'
    with closing(sqlite3.connect(path,timeout=3)) as db,db:
        os.chmod(path,0o600)
        save(db,observations(controllers,out,now),now)


def lookup(db,mac,now,detail=False):
    secret=db.execute('SELECT secret FROM salt WHERE id=1').fetchone()[0]
    k=token(secret,mac)
    if detail:
        sql='SELECT kind,scope,at,at,site FROM fixes WHERE k=? AND at>=? ORDER BY at DESC LIMIT 2100'
    else:
        sql='SELECT kind,scope,first,last,site FROM changes WHERE k=? AND last>=? ORDER BY last DESC LIMIT 2100'
    cutoff=now-(7 if detail else 90)*DAY
    return [dict(kind=kind,scope=scope,first=max(first,cutoff),earlier=first<cutoff,last=last,site=json.loads(site))
            for kind,scope,first,last,site in db.execute(sql,(k,cutoff))]
