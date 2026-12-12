"""Scoped observations only. No stored client MAC or IP, no assertion of a person's identity."""
from collections import Counter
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
            if not node or not node.get('scope') or not loc.get('accessHint') or not loc.get('port'):
                continue
            times=[]
            for name in ('netdisco','librenms'):
                report=loc.get('reports',{}).get(name)
                src=seed.get('sources',{}).get(name,{})
                if (src.get('pollStatus')=='ok' and not src.get('apiIssue') and fresh(report)
                        and fresh(src.get('observedAt')) and fresh(src.get('apiAt'))):
                    times.append(epoch(report))
            if len(times)==2 and abs(times[0]-times[1])<=600:
                found.append((max(times),node['scope'],node['name'],loc['port']))
        if len(found)==1:
            at,scope,device,port=found[0]
            yield names[r['id']],at,'wired',scope,device,port,'',r.get('vlan')


REQUIRED = {
    'aruba-ac': {
        'wlsxWlanStationEntry': ('wlanStaIsAssociated', 'wlanStaApBssid'),
        'wlsxWlanAPBssidEntry': (),
        'wlsxWlanAPEntry': ('wlanAPStatus',),
    },
    'h3c-ac': {
        'hh3cDot11StationAssociateEntry': (),
        'hh3cDot11StationAPRelationEntry': ('hh3cDot11CurrAPID',),
        'hh3cDot11APObjectStatusEntry': ('hh3cDot11APOperationStatus',),
    },
}


def controller_issue(c, now):
    if c.get('retained') or c.get('status') not in ('complete','partial'):
        return 'controller_unavailable'
    if not 0 <= now-epoch(c.get('seenAt')) <= 1200:
        return 'controller_stale'
    required = REQUIRED.get(c.get('kind'))
    if not required:
        return 'unknown_controller'
    coverage = {t['table']:t for t in c.get('coverage',[])}
    for table, fields in required.items():
        t = coverage.get(table,{})
        if (t.get('status') != 'complete' or not 0 <= now-epoch(t.get('at')) <= 1200
                or any(t.get('fields',{}).get(f) != 'complete' for f in fields)):
            return table
    return None


def observations(controllers,out,now,stats=None):
    def read(rel):
        path=out/'relations'/rel
        return json.loads(path.read_text(encoding='utf8')) if path.is_file() else {}
    nodes={n['id']:n for n in read('other-devices.json').get('nodes',[])}
    for c in controllers:
        scope=nodes.get(c.get('id'),{}).get('scope')
        issue=controller_issue(c,now) if scope else 'scope_missing'
        aps={a['id']:a for a in c.get('aps',[])}
        ap_ids=Counter(a['id'] for a in c.get('aps',[]))
        ap_names=Counter(a.get('name') for a in c.get('aps',[]) if not a.get('retained'))
        for s in c.get('stations',[]):
            if stats is not None:
                stats['read']+=1
            at=epoch(s.get('seenAt'))
            ap=aps.get(s.get('apId'))
            reason=issue
            if not reason:
                if s.get('associated') is not True or s.get('retained') or not 0<=now-at<=1200:
                    reason='association_invalid'
                elif (not ap or not s.get('apName') or ap.get('name')!=s['apName']
                      or ap_ids[ap['id']]!=1 or ap_names[s['apName']]!=1
                      or (c['kind']=='aruba-ac' and not s.get('bssid'))):
                    reason='ap_unresolved'
                elif (ap.get('retained') or ap.get('online') is not True
                      or not 0<=now-epoch(ap.get('seenAt'))<=1200):
                    reason='ap_unavailable'
            if reason:
                if stats is not None:
                    stats[reason]+=1
                continue
            yield s.get('mac'),at,'wifi',scope,c['name'],s['apName'],s.get('ssid') or '',s.get('vlan')
    feed=read('provider-evidence.json')
    path=feed.get('detailPath') or ''
    if re.fullmatch(r'data/relations/providers/candidates-[a-f0-9]{20}\.json',path):
        candidates=read(path.removeprefix('data/relations/')).get('records',[])
        ids=read('endpoint-search.json')
        if feed.get('generatedAt')==ids.get('generatedAt') and ids.get('detailPath')==path:
            yield from wired(feed,candidates,ids.get('records',[]),nodes,now)


def save(db, samples, now, stats=None):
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
    counts=Counter()
    for mac,at,kind,scope,device,port,ssid,vlan in samples:
        if not scope:
            continue
        try:
            k=token(secret,mac)
        except ValueError:
            if stats is not None and kind=='wifi':
                stats['invalid_mac']+=1
            continue
        if not 0<=now-at<=7200:
            continue
        location=json.dumps([str(device),str(port),str(ssid),str(vlan or '')],ensure_ascii=False)
        unique.setdefault((k,kind,scope),set()).add((at,location))
        counts[k,kind,scope]+=1
    for key,items in unique.items():
        track=stats is not None and key[1]=='wifi'
        if len(items)!=1:
            if track:
                stats['conflicting_associations']+=counts[key]
            continue
        if track and counts[key]>1:
            stats['duplicate']+=counts[key]-1
        at,site=next(iter(items))
        last=db.execute('SELECT first,last,site FROM changes WHERE k=? AND kind=? AND scope=? ORDER BY first DESC LIMIT 1',key).fetchone()
        if last and at<=last[1]:
            if track:
                stats['already_saved']+=1
            continue
        db.execute('INSERT OR IGNORE INTO fixes VALUES(?,?,?,?,?)',(*key,at,site))
        if track:
            stats['accepted']+=1
        if last and last[2]==site and at-last[1]<=(7200 if key[1]=='wired' else 1500):
            db.execute('UPDATE changes SET last=? WHERE k=? AND kind=? AND scope=? AND first=?',(at,*key,last[0]))
        else:
            db.execute('INSERT INTO changes VALUES(?,?,?,?,?,?)',(*key,at,at,site))


def capture(root,out,controllers):
    now=int(time.time())
    path=root/'positions.sqlite3'
    stats=Counter()
    with closing(sqlite3.connect(path,timeout=3)) as db,db:
        os.chmod(path,0o600)
        save(db,observations(controllers,out,now,stats),now,stats)
    total=stats.pop('read',0)
    accepted=stats.pop('accepted',0)
    report=dict(read=total,accepted=accepted,skipped=total-accepted,reasons=dict(stats))
    print(json.dumps({'wirelessPositions':report}))
    return report


def lookup(db,mac,now,detail=False):
    secret=db.execute('SELECT secret FROM salt WHERE id=1').fetchone()[0]
    k=token(secret,mac)
    if detail:
        sql='SELECT kind,scope,at,at,site FROM fixes WHERE k=? AND at>=? ORDER BY at DESC LIMIT 2100'
    else:
        sql='SELECT kind,scope,first,last,site FROM changes WHERE k=? AND last>=? ORDER BY last DESC LIMIT 2100'
    cutoff=now-(7 if detail else 90)*DAY
    def public_scope(scope):
        if re.fullmatch('S-[a-f0-9]{6}',scope):  # Historical provider alias.
            return scope
        return 'S-'+hmac.new(secret,b'scope\x00'+scope.encode(),hashlib.sha256).hexdigest()[:12]
    return [dict(kind=kind,scope=public_scope(scope),first=max(first,cutoff),earlier=first<cutoff,last=last,site=json.loads(site))
            for kind,scope,first,last,site in db.execute(sql,(k,cutoff))]
