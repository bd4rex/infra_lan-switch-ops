#!/usr/bin/env python3
"""Detailed metrics on the existing registered targets. All requests are GET / GETBULK."""
import argparse
from contextlib import closing, ExitStack
import hashlib
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import shutil
import ap_health
import power
import position_history
import trends
import quality
import time

from collect_relations import read, publish, registered, baseline_locked, schedule_window, now
from evidence import managed_id
from metric_reader import MetricReader, group, public_value
from metric_math import interface_rates, uptime_continuous
from snmp_read import ReadError
from wireless_model import normalize_wireless

HERE = Path(__file__).resolve().parent
IF = '1.3.6.1.2.1.2.2.1.'
IFX = '1.3.6.1.2.1.31.1.1.1.'
PORT_FIELDS = {k: {'oid': root + str(col), 'syntax': syntax} for k, root, col, syntax in [
    ('name', IFX, 1, 'DisplayString'), ('description', IF, 2, 'DisplayString'), ('alias', IFX, 18, 'DisplayString'),
    ('type', IF, 3, 'Integer32'), ('admin', IF, 7, 'Integer32'), ('oper', IF, 8, 'Integer32'),
    ('speedMbps', IFX, 15, 'Gauge32'), ('speedBps', IF, 5, 'Gauge32'), ('discontinuity', IFX, 19, 'TimeTicks'),
    ('inOctets', IFX, 6, 'Counter64'), ('outOctets', IFX, 10, 'Counter64'),
    ('inUcast', IFX, 7, 'Counter64'), ('outUcast', IFX, 11, 'Counter64'),
    ('inMulticast', IFX, 8, 'Counter64'), ('outMulticast', IFX, 12, 'Counter64'),
    ('inBroadcast', IFX, 9, 'Counter64'), ('outBroadcast', IFX, 13, 'Counter64'),
    ('inErrors', IF, 14, 'Counter32'), ('outErrors', IF, 20, 'Counter32'),
    ('inDiscards', IF, 13, 'Counter32'), ('outDiscards', IF, 19, 'Counter32')]}


def profiles(target):
    model = (target.get('model', '') + ' ' + target.get('n', '')).lower()
    if '7210' in model:
        return {'all', 'aruba-ac'}, 'aruba-ac'
    if 'wx' in model or 'h3cac' in model:
        return {'all', 'h3c', 'h3c-ac'}, 'h3c-ac'
    if any(t in model for t in ('2930', 'aruba', 'procurve')):
        return {'all', 'aruba-switch'}, 'switch'
    if 's5110' in model and 'pwr' in model:
        return {'all', 'h3c', 'h3c-poe'}, 'switch'
    return {'all', 'h3c'}, 'switch'


def pse_spec(spec, active, old):
    # Unpopulated PSE tables can take seconds per column on modular switches.
    # Check presence cheaply, request detailed counters when a PSE is known.
    key = spec['key']
    if key not in ('pethPsePortEntry','pethMainPseEntry') or active.intersection({'aruba-switch','h3c-poe'}):
        return spec
    if old.get('tables',{}).get(key,{}).get('rows'):
        return spec
    field='pethPsePortDetectionStatus' if key=='pethPsePortEntry' else 'pethMainPsePower'
    return dict(spec,fields={field:spec['fields'][field]})


def read_budget(target, kind):
    if kind in ('aruba-ac','h3c-ac'):
        return 85
    # Large stacked switches can spend 20s on IF-MIB alone.
    return 65 if 'S5500V3' in str(target.get('model','')).upper() else 30


def interfaces(reader, previous, uptime, uptime_at=None):
    raw, quality = reader.columns(PORT_FIELDS, limit=1024)
    indexes = sorted({i for values in raw.values() for i in values})
    at = now()
    seconds = datetime.fromisoformat(at).timestamp() - datetime.fromisoformat(previous['seenAt']).timestamp() if previous and previous.get('seenAt') else None
    old = {p['index']: p for p in (previous or {}).get('interfaces', {}).get('rows', [])}
    restarted = bool(previous and not uptime_continuous(
        previous, {'uptime':uptime, 'uptimeAt':uptime_at}, seconds))
    rows = []
    for index in indexes:
        if len(index) != 1:
            continue
        p = {k: public_value(v[index], PORT_FIELDS[k]) for k, v in raw.items() if index in v}
        p['index'] = str(index[0])
        p['name'] = p.get('name') or p.get('description') or 'ifIndex ' + p['index']
        p['speedMbps'] = p.get('speedMbps') or (p.get('speedBps', 0) / 1e6) or None
        prev=old.get(p['index'])
        if prev and (prev.get('name')!=p['name'] or prev.get('type')!=p.get('type')):
            prev=None
        rows.append(interface_rates(prev,p,seconds,restarted))
    return {'rows': rows, 'quality': quality, 'status': 'complete' if all(v in ('complete', 'empty-or-unsupported') for v in quality.values()) else 'partial'}, at


def hardware_key(device):
    serials = sorted(row['values']['entPhysicalSerialNum'].strip() for row in
        device.get('tables',{}).get('entPhysicalEntry',{}).get('rows',[])
        if row['values'].get('entPhysicalClass') == 3 and row['values'].get('entPhysicalSerialNum'))
    return hashlib.sha256(json.dumps([device['id'],device.get('model'),serials],
                                         sort_keys=True).encode()).hexdigest()[:32]


def prepare_identity(device, old):
    device['seriesKey']='d-'+hardware_key(device)
    if not old or old.get('id')!=device['id'] or old.get('retained') or hardware_key(old)!=hardware_key(device):
        for p in device['interfaces']['rows']:
            interface_rates(None,p,None)
    for p in device['interfaces']['rows']:
        p['seriesKey']='p-'+hashlib.sha256(json.dumps([p['index'],p['name'],p.get('type')]).encode()).hexdigest()[:24]


def history(root, devices, wireless, relations_path=None):
    try:
        relations = read(relations_path, {}) if relations_path else {}
    except (OSError, ValueError):
        relations = {}
    with closing(sqlite3.connect(root / 'metrics.sqlite3', timeout=10)) as db:
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('CREATE TABLE IF NOT EXISTS ports(device TEXT,port TEXT,at INTEGER,rx REAL,tx REAL,errors_in INTEGER,errors_out INTEGER,discards_in INTEGER,discards_out INTEGER,PRIMARY KEY(device,port,at))')
        db.execute('CREATE TABLE IF NOT EXISTS aps(controller TEXT,ap TEXT,at INTEGER,online INTEGER,clients INTEGER,rx REAL,tx REAL,PRIMARY KEY(controller,ap,at))')
        db.execute('CREATE INDEX IF NOT EXISTS ports_expiry ON ports(at)')
        db.execute('CREATE INDEX IF NOT EXISTS aps_expiry ON aps(at)')
        db.execute('CREATE TABLE IF NOT EXISTS series_labels(kind TEXT,device TEXT,port TEXT,name TEXT,label TEXT,last_seen INTEGER,PRIMARY KEY(kind,device,port))')
        with db:
            for d in devices:
                if not d.get('seenAt') or d.get('retained'):
                    continue
                at = int(datetime.fromisoformat(d['seenAt']).timestamp())
                rows=d.get('interfaces', {}).get('rows', [])
                db.executemany('INSERT OR IGNORE INTO ports VALUES(?,?,?,?,?,?,?,?,?)', [(d['seriesKey'],p['seriesKey'],at,p.get('rxBps'),p.get('txBps'),p.get('deltaInErrors'),p.get('deltaOutErrors'),p.get('deltaInDiscards'),p.get('deltaOutDiscards')) for p in rows if p.get('oper')==1 or p.get('deltaInErrors') or p.get('deltaOutErrors')])
                db.executemany('INSERT OR REPLACE INTO series_labels VALUES(?,?,?,?,?,?)',
                    [('port',d['seriesKey'],p['seriesKey'],d['name'],p['name'],at) for p in rows])
            for c in wireless:
                for ap in c.get('aps', []):
                    if not ap.get('seenAt') or ap.get('retained'):
                        continue
                    at = int(datetime.fromisoformat(ap['seenAt']).timestamp())
                    db.execute('INSERT OR IGNORE INTO aps VALUES(?,?,?,?,?,?,?)', (c['seriesKey'],ap['id'],at,ap_health.observed_online(c,ap),ap.get('clients'),ap.get('rxBps'),ap.get('txBps')))
                    db.execute('INSERT OR REPLACE INTO series_labels VALUES(?,?,?,?,?,?)',('ap',c['seriesKey'],ap['id'],c['name'],ap['id'],at))
            space = shutil.disk_usage(root).free>5*2**30
            ap_health.save_speed(db, devices if space else [], relations, controllers=wireless)
            if space:
                trends.record(db,power.samples(devices))
            cutoff = int(time.time()) - 30 * 86400
            for table in ('ports','aps'):
                db.execute('DELETE FROM '+table+' WHERE at < ?', (cutoff,))
            db.execute('DELETE FROM series_labels WHERE last_seen < ?', (cutoff,))


def run(config, only=None, output=None, state_dir=None):
    cfg = read(config)
    state = Path(state_dir or HERE / 'metrics-state')
    normal=Path(cfg['output']).parents[1].resolve()
    out=Path(output or normal).resolve()
    state=state.resolve()
    if only is not None:
        forbidden=(normal,(HERE/'metrics-state').resolve())
        if (not only.strip() or not output or not state_dir or out==state or
            any(p==root or root in p.parents or p in root.parents for root in forbidden for p in (out,state))):
            raise ValueError('--only requires separate --output and --state-dir outside the live paths')
    state.mkdir(parents=True, exist_ok=True)
    with (state / 'run.lock').open('a') as lock, ExitStack() as scoped:
        if only:
            collection = scoped.enter_context((HERE/'collection.lock').open('a'))
            fcntl.flock(collection, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('metrics already running')
            return
        if baseline_locked(Path(cfg['baselineLock'])) or schedule_window(datetime.now()) < 30:
            if not only:quality.skipped(state,'metrics','基线巡检占用窗口')
            print('metrics deferred for baseline')
            return
        clock = datetime.now()
        budget = min(schedule_window(clock), 325 - ((clock.minute*60+clock.second)%600)) if not only else min(100,schedule_window(clock))
        if budget < 25:
            if not only:quality.skipped(state,'metrics','采集时间不足')
            print('metrics deferred for the next scheduled observation')
            return
        end = time.monotonic()+budget
        targets = registered(cfg['infraTargets'])
        if only:
            names = set(only.split(','))
            if names - {d['n'] for d in targets}:
                raise ValueError('test target is not registered')
            targets = [d for d in targets if d['n'] in names]
        credential = Path(cfg['credentialFile']).read_text().rstrip('\r\n')
        specs = read(HERE / 'metric-profiles.json')['groups']
        previous = {v['id']:v for v in read(state / 'previous.json', {}).values() if v.get('id')}
        old_wireless = {c['id']: c for c in read(out / 'wireless.json', {}).get('controllers', []) if c.get('id')}
        def poll_one(t):
            old = previous.get(managed_id(t), {})
            active, kind = profiles(t)
            result = dict(id=managed_id(t), name=t['n'], address=t['ip'], model=t.get('model'), role=t.get('role'), kind=kind, status='unavailable', attemptedAt=now(), tables={})
            if time.monotonic() >= end or baseline_locked(Path(cfg['baselineLock'])):
                return dict(old or result, retained=True, status='deferred', attemptedAt=now())
            reader = MetricReader(t['ip'], credential, timeout=1.2, deadline=min(end, time.monotonic() + read_budget(t,kind)))
            try:
                result['uptime'] = reader.get('1.3.6.1.2.1.1.3.0')
                if not isinstance(result['uptime'], (float, int)):
                    raise ReadError('uptime unavailable')
                result['uptimeAt'] = now()
                result['collectorAddress'] = getattr(reader,'local_address',None)
                result['interfaces'], result['seenAt'] = interfaces(reader, old, result['uptime'], result['uptimeAt'])
                expected = [spec for spec in specs if spec['profile'] in active]
                for spec in specs:
                    if spec['profile'] not in active:
                        continue
                    if time.monotonic() >= reader.deadline or baseline_locked(Path(cfg['baselineLock'])):
                        break
                    compact=(spec['key']=='hh3cTransceiverInfoEntry' and
                             str(t.get('model','')).upper().startswith(('E552','E528','S5024','S5110')))
                    table = group(reader, pse_spec(spec,active,old), compact=compact)
                    table['at'] = now()
                    result['tables'][spec['key']] = table
                result['status'] = 'complete' if len(result['tables']) == len(expected) and result['interfaces']['status'] == 'complete' and all(t['status'] in ('complete', 'empty-or-unsupported') for t in result['tables'].values()) else 'partial'
                result['coverage'] = {'expectedTables': len(expected), 'readTables': len(result['tables'])}
                result['unread'] = [spec['key'] for spec in expected if spec['key'] not in result['tables']]
                prepare_identity(result,old)
                power.normalize(result,old)
                result['alerts'] = health_alerts(result)
                return result
            except (ReadError, OSError, ValueError):
                return dict(old or result, retained=True, status='unavailable', attemptedAt=now())
        def poll(t):
            t0=time.monotonic()
            row=poll_one(t)
            row['elapsedMs']=round(1000*(time.monotonic()-t0))
            return row
        # Controllers first: their table windows are longer. Four bounded readers, no target expansion.
        targets.sort(key=lambda t: (-read_budget(t,profiles(t)[1]), previous.get(managed_id(t), {}).get('seenAt') or ''))
        started = now()
        t0=time.monotonic()
        with ThreadPoolExecutor(max_workers=4) as pool:
            devices = list(pool.map(poll, targets))
        updated = {d['id']: d for d in devices}
        controllers = [normalize_wireless(d, old_wireless.get(d['id'])) for d in devices if d['kind'] in ('aruba-ac', 'h3c-ac')]
        history(state, devices, controllers, None if only else cfg['output'])
        if not only:
            try:
                position=position_history.capture(state,out,controllers)
            except (sqlite3.Error,OSError,ValueError,KeyError,TypeError) as exc:
                position=None
                print("position history skipped",type(exc).__name__)
        publish(state / 'previous.json', updated, 0o600)
        publish(out / 'telemetry.json', dict(schema=1, generatedAt=now(), startedAt=started, intervalMinutes=10, retentionDays=30, devices=devices), 0o644)
        publish(out / 'wireless.json', dict(schema=1, generatedAt=now(), controllers=controllers), 0o644)
        if not only:
            quality.metric_run(state,devices,previous,time.monotonic()-t0,position)
            quality.baseline_runs(state,out/'ops.db')
        print(json.dumps({'devices': len(devices), 'states': {s: sum(d['status'] == s for d in devices) for s in ('complete', 'partial', 'unavailable', 'deferred')}, 'controllers': [{k: c[k] for k in ('name', 'status')} | {'aps':len(c['aps']), 'stations':len(c['stations'])} for c in controllers]}, ensure_ascii=False))


def health_alerts(device):
    alerts = []
    for table in device.get('tables', {}).values():
        for row in table['rows']:
            for name, value in row['values'].items():
                meaning = table['fields'][name].get('enums', {}).get(str(value), '')
                if name == 'hpicfSensorStatus' and meaning in ('bad', 'warning'):
                    alerts.append({'field':name, 'index':row['index'], 'value':meaning})
                if name == 'hh3cEntityExtErrorStatus' and meaning not in ('notSupported','normal','noError','entityAbsent','notInstalled'):
                    alerts.append({'field':name,'index':row['index'],'value':meaning or '未知实体状态 %s，待核对' % value})
                if name in ('sysExtFanStatus','sysExtPowerSupplyStatus') and meaning != 'active':
                    component = '风扇' if name=='sysExtFanStatus' else '电源'
                    # ActiveState has no "not installed" distinction. Do not infer hardware failure.
                    active = sum(item['values'].get(name)==1 for item in table['rows'])
                    alerts.append({'field':name,'index':row['index'],'value':'%s状态 %s，同表活动 %d，待核实安装及冗余' % (component,meaning or value,active)})
    return alerts


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--config', default=str(HERE / 'site.json'))
    p.add_argument('--only')
    p.add_argument('--output')
    p.add_argument('--state-dir')
    args = p.parse_args()
    os.umask(0o077)
    run(args.config, args.only, args.output, args.state_dir)
