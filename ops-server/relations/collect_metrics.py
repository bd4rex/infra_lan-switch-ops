#!/usr/bin/env python3
"""Detailed metrics on the existing registered targets. All requests are GET / GETBULK."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import time

from collect_relations import read, publish, registered, baseline_locked, schedule_window, now
from evidence import managed_id
from metric_reader import MetricReader, group, public_value
from metric_math import interface_rates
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
    return {'all', 'h3c'}, 'switch'


def interfaces(reader, previous, uptime):
    raw, quality = reader.columns(PORT_FIELDS, limit=1024)
    indexes = sorted({i for values in raw.values() for i in values})
    at = now()
    seconds = datetime.fromisoformat(at).timestamp() - datetime.fromisoformat(previous['seenAt']).timestamp() if previous and previous.get('seenAt') else None
    old = {p['index']: p for p in (previous or {}).get('interfaces', {}).get('rows', [])}
    restarted = bool(previous and isinstance(previous.get('uptime'), (int, float)) and uptime < previous['uptime'])
    rows = []
    for index in indexes:
        if len(index) != 1:
            continue
        p = {k: public_value(v[index], PORT_FIELDS[k]) for k, v in raw.items() if index in v}
        p['index'] = str(index[0])
        p['name'] = p.get('name') or p.get('description') or 'ifIndex ' + p['index']
        p['speedMbps'] = p.get('speedMbps') or (p.get('speedBps', 0) / 1e6) or None
        rows.append(interface_rates(old.get(p['index']), p, seconds, restarted))
    return {'rows': rows, 'quality': quality, 'status': 'complete' if all(v in ('complete', 'empty-or-unsupported') for v in quality.values()) else 'partial'}, at


def history(root, devices, wireless):
    db = sqlite3.connect(root / 'metrics.sqlite3', timeout=10)
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('CREATE TABLE IF NOT EXISTS ports(device TEXT,port TEXT,at INTEGER,rx REAL,tx REAL,errors_in INTEGER,errors_out INTEGER,discards_in INTEGER,discards_out INTEGER,PRIMARY KEY(device,port,at))')
    db.execute('CREATE TABLE IF NOT EXISTS aps(controller TEXT,ap TEXT,at INTEGER,online INTEGER,clients INTEGER,rx REAL,tx REAL,PRIMARY KEY(controller,ap,at))')
    with db:
        for d in devices:
            if not d.get('seenAt') or d.get('retained'):
                continue
            at = int(datetime.fromisoformat(d['seenAt']).timestamp())
            db.executemany('INSERT OR IGNORE INTO ports VALUES(?,?,?,?,?,?,?,?,?)', [(d['name'], p['name'], at, p.get('rxBps'), p.get('txBps'), p.get('deltaInErrors'), p.get('deltaOutErrors'), p.get('deltaInDiscards'), p.get('deltaOutDiscards')) for p in d.get('interfaces', {}).get('rows', []) if p.get('oper') == 1 or p.get('deltaInErrors') or p.get('deltaOutErrors')])
        for c in wireless:
            for ap in c.get('aps', []):
                if not ap.get('seenAt') or ap.get('retained'):
                    continue
                at = int(datetime.fromisoformat(ap['seenAt']).timestamp())
                db.execute('INSERT OR IGNORE INTO aps VALUES(?,?,?,?,?,?,?)', (c['name'], ap['id'], at, ap.get('online'), ap.get('clients'), ap.get('rxBps'), ap.get('txBps')))
        cutoff = int(time.time()) - 30 * 86400
        db.execute('DELETE FROM ports WHERE at < ?', (cutoff,))
        db.execute('DELETE FROM aps WHERE at < ?', (cutoff,))
    db.close()


def run(config, only=None, output=None, state_dir=None):
    cfg = read(config)
    state = Path(state_dir or HERE / 'metrics-state')
    state.mkdir(parents=True, exist_ok=True)
    out = Path(output or Path(cfg['output']).parents[1])
    with (state / 'run.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('metrics already running')
            return
        if baseline_locked(Path(cfg['baselineLock'])) or schedule_window(datetime.now()) < 30:
            print('metrics deferred for baseline')
            return
        end = time.monotonic() + min(400, schedule_window(datetime.now()))
        targets = registered(cfg['infraTargets'])
        if only:
            names = set(only.split(','))
            if names - {d['n'] for d in targets}:
                raise ValueError('test target is not registered')
            targets = [d for d in targets if d['n'] in names]
        credential = Path(cfg['credentialFile']).read_text().rstrip('\r\n')
        specs = read(HERE / 'metric-profiles.json')['groups']
        previous = read(state / 'previous.json', {})
        old_wireless = {c['name']: c for c in read(out / 'wireless.json', {}).get('controllers', [])}
        def poll(t):
            old = previous.get(t['n'], {})
            active, kind = profiles(t)
            result = dict(id=managed_id(t), name=t['n'], address=t['ip'], model=t.get('model'), role=t.get('role'), kind=kind, status='unavailable', attemptedAt=now(), tables={})
            if time.monotonic() >= end or baseline_locked(Path(cfg['baselineLock'])):
                return dict(old or result, retained=True, status='deferred', attemptedAt=now())
            reader = MetricReader(t['ip'], credential, timeout=1.2, deadline=min(end, time.monotonic() + (85 if 'ac' in kind else 30)))
            try:
                result['uptime'] = reader.get('1.3.6.1.2.1.1.3.0')
                if not isinstance(result['uptime'], (float, int)):
                    raise ReadError('uptime unavailable')
                result['interfaces'], result['seenAt'] = interfaces(reader, old, result['uptime'])
                expected = [spec for spec in specs if spec['profile'] in active]
                for spec in specs:
                    if spec['profile'] not in active:
                        continue
                    if time.monotonic() >= reader.deadline or baseline_locked(Path(cfg['baselineLock'])):
                        break
                    table = group(reader, spec)
                    table['at'] = now()
                    result['tables'][spec['key']] = table
                result['status'] = 'complete' if len(result['tables']) == len(expected) and result['interfaces']['status'] == 'complete' and all(t['status'] in ('complete', 'empty-or-unsupported') for t in result['tables'].values()) else 'partial'
                result['coverage'] = {'expectedTables': len(expected), 'readTables': len(result['tables'])}
                result['alerts'] = health_alerts(result)
                return result
            except (ReadError, OSError, ValueError):
                return dict(old or result, retained=True, status='unavailable', attemptedAt=now())
        # Controllers first: their table windows are longer. Four bounded readers, no target expansion.
        targets.sort(key=lambda t: (0 if 'ac' in profiles(t)[1] else 1, previous.get(t['n'], {}).get('seenAt') or ''))
        started = now()
        with ThreadPoolExecutor(max_workers=4) as pool:
            devices = list(pool.map(poll, targets))
        updated = dict(previous)
        updated.update({d['name']: d for d in devices})
        controllers = [normalize_wireless(d, old_wireless.get(d['name'])) for d in devices if d['kind'] in ('aruba-ac', 'h3c-ac')]
        history(state, devices, controllers)
        publish(state / 'previous.json', updated, 0o600)
        publish(out / 'telemetry.json', dict(schema=1, generatedAt=now(), startedAt=started, intervalMinutes=10, retentionDays=30, devices=devices), 0o644)
        publish(out / 'wireless.json', dict(schema=1, generatedAt=now(), controllers=controllers), 0o644)
        print(json.dumps({'devices': len(devices), 'states': {s: sum(d['status'] == s for d in devices) for s in ('complete', 'partial', 'unavailable', 'deferred')}, 'controllers': [{k: c[k] for k in ('name', 'status')} | {'aps':len(c['aps']), 'stations':len(c['stations'])} for c in controllers]}, ensure_ascii=False))


def health_alerts(device):
    alerts = []
    for table in device.get('tables', {}).values():
        for row in table['rows']:
            for name, value in row['values'].items():
                meaning = table['fields'][name].get('enums', {}).get(str(value), '')
                if name == 'hpicfSensorStatus' and meaning in ('bad', 'warning'):
                    alerts.append({'field':name, 'index':row['index'], 'value':meaning})
                if name == 'hh3cEntityExtErrorStatus' and meaning not in ('', 'notSupported', 'normal', 'noError', 'entityAbsent', 'notInstalled'):
                    alerts.append({'field':name, 'index':row['index'], 'value':meaning})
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
