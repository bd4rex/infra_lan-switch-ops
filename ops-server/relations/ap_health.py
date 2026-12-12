"""Controller transitions and PoE port speed observations. All times in seconds."""
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import math
import re
import time


WINDOW = 2 * 3600
MAX_GAP = 15 * 60
LIVE = 20 * 60
LLDP_LIVE = 65 * 60
RETENTION = 7 * 86400


def epoch(at):
    try:
        return int(datetime.fromisoformat(at).timestamp())
    except (TypeError, ValueError, OverflowError):
        return None


def fresh(at, now, limit=LIVE):
    return at is not None and 0 <= now - at <= limit


def mac(value):
    value = re.sub(r'[:.\-]', '', str(value or '').strip()).lower()
    if re.fullmatch('[0-9a-f]{12}', value) and int(value, 16) and not int(value[:2], 16) & 1:
        return value
    return None


def name(value):
    return str(value or '').strip().casefold()


def peer_key(address):
    # Port history needs only identity equality, not the original LLDP address.
    return hashlib.sha256(address.encode('ascii')).digest()[:16] if address else None


def neighbors(relations, now):
    """Retain only unique, current, directly observed switch-to-peer bindings."""
    if not isinstance(relations, dict) or relations.get('attempt', {}).get('status') not in (None, 'completed', 'partial'):
        return {}
    finished = relations.get('finishedAt') or relations.get('observedAt')
    if finished and not fresh(epoch(finished), now, LLDP_LIVE):
        return {}
    nodes = {n['id']: n for n in relations.get('nodes', [])}
    ports = defaultdict(list)
    for edge in relations.get('edges', []):
        at = epoch(edge.get('seenAt'))
        if (edge.get('kind') != 'lldp' or edge.get('current') is not True or
                not fresh(at, now, LLDP_LIVE)):
            continue
        local = edge.get('a'), name(edge.get('aPort'))
        peer = nodes.get(edge.get('b'), {})
        remote = str(edge.get('bPort') or '').strip()
        label = name(peer.get('name'))
        labeled = remote.upper().startswith('MAC ')
        address = mac(remote[4:] if labeled else remote)
        if not address and not re.search(r'\bAP\b|无线接入点|access point', peer.get('role') or '', re.I):
            label = ''
        if (peer.get('identityConflict') or peer.get('category') == '基础设备' or
                nodes.get(local[0], {}).get('identityConflict') or edge.get('ambiguous') or
                (labeled and not address)):
            address = label = None
        # Even an unidentified second neighbor makes the port ambiguous.
        ports[local].append((address, label, at))
    addresses = Counter(address for rows in ports.values() for address, _, _ in rows if address)
    labels = Counter(label for rows in ports.values() for _, label, _ in rows if label)
    result = {}
    for port, entries in ports.items():
        if len(entries) != 1 or not all(port):
            continue
        address, label, _ = entries[0]
        if (addresses[address] if address else labels[label]) == 1:
            result[port] = entries[0]
    return result


def live_speed(port):
    speed = port.get('speed')
    if (port.get('link') == 1 and type(speed) in (int, float)
            and math.isfinite(speed) and speed > 0):
        return speed
    return None


def save_speed(db, devices, relations=None, now=None):
    """Join the caller's transaction. Unknown speeds and peers break continuity."""
    now = int(time.time() if now is None else now)
    db.execute('''CREATE TABLE IF NOT EXISTS port_speed(
        device TEXT, port TEXT, at INTEGER, peer BLOB, speed REAL,
        PRIMARY KEY(device,port,at)) WITHOUT ROWID''')
    db.execute('CREATE INDEX IF NOT EXISTS port_speed_expiry ON port_speed(at)')
    db.execute('DELETE FROM port_speed WHERE at < ?', (now - RETENTION,))
    peers = neighbors(relations, now)
    samples = []
    for d in devices:
        at = epoch(d.get('seenAt'))
        if d.get('retained') or not d.get('seriesKey') or not fresh(at, now):
            continue
        for p in d.get('power', {}).get('ports', []):
            if not p.get('key') or not p.get('index'):
                continue
            peer, _, seen = peers.get((d['id'], name(p.get('name'))), (None, None, None))
            if not fresh(seen, at, LLDP_LIVE):
                peer = None
            samples.append((d['seriesKey'], p['key'], at, peer_key(peer), live_speed(p)))
    db.executemany('INSERT OR IGNORE INTO port_speed VALUES (?,?,?,?,?)', samples)


def observed_online(controller, ap):
    """An H3C sample records whether the AP was in the run state."""
    if controller.get('retained') or ap.get('retained'):
        return None
    if controller.get('kind') == 'h3c-ac':
        status = next((t for t in controller.get('coverage', [])
                       if t.get('table') == 'hh3cDot11APObjectStatusEntry'), None)
        if status and (status.get('status') != 'complete' or
                       status.get('fields', {}).get('hh3cDot11APOperationStatus', 'complete') != 'complete'):
            return None
        if ap.get('state') in ('join', 'joinConfirm', 'download', 'config'):
            return False
        if ap.get('state') == 'run':
            return True
        if ap.get('state') is not None:
            return None
    return ap.get('online') if type(ap.get('online')) is bool else None


def history(db, now):
    timelines, speeds = defaultdict(list), defaultdict(list)
    if db is None:
        return timelines, speeds
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'aps' in tables:
        for controller, ap, at, online in db.execute(
                'SELECT controller,ap,at,online FROM aps WHERE at BETWEEN ? AND ? ORDER BY at',
                (now - WINDOW, now)):
            timelines[controller, ap].append(dict(at=at, online=bool(online) if online in (0, 1) else None))
    if 'port_speed' in tables:
        for device, key, at, peer, speed in db.execute(
                'SELECT device,port,at,peer,speed FROM port_speed WHERE at BETWEEN ? AND ? ORDER BY at DESC',
                (now - LIVE - MAX_GAP, now)):
            speeds[device, key].append((at, peer, speed))
    return timelines, speeds


def transitions(timeline):
    changes = drops = 0
    last = None
    for a, b in zip(timeline, timeline[1:]):
        if (a['online'] is None or b['online'] is None or a['online'] == b['online']
                or not 0 < b['at'] - a['at'] <= MAX_GAP):
            continue
        changes += 1
        if a['online']:
            drops += 1
            last = b['at']
    return dict(samples=sum(t['online'] is not None for t in timeline), timeline=timeline,
                changes=changes, drops=drops, frequent=drops >= 2, lastDrop=last)


def port_map(devices, peers, aps):
    addresses = defaultdict(list)
    names = defaultdict(list)
    for i, (_, ap) in enumerate(aps):
        address = mac(ap.get('mac'))
        label = name(ap.get('name'))
        if address:
            addresses[address].append(i)
        if label:
            names[label].append(i)
    matches = defaultdict(list)
    for d in devices:
        for p in d.get('power', {}).get('ports', []):
            peer = peers.get((d.get('id'), name(p.get('name'))))
            if not peer or not p.get('index'):
                continue
            address, label, seen = peer
            by_name = names.get(label, [])
            hits = addresses.get(address, []) if address else by_name
            if len(hits) != 1 or (address and len(by_name) == 1 and hits != by_name):
                continue
            matches[hits[0]].append((d, p, address, seen))
    return {i: rows[0] for i, rows in matches.items() if len(rows) == 1}


def attach(row, match, speeds, now):
    row.update(deviceId=None, device=None, port=None, index=None, watts=None,
               speed=None, link=None, slow=False, downgraded=False, previousSpeed=None,
               speedAt=None, previousSpeedAt=None, lldpAt=None,
               basis='未取得唯一 LLDP 接入口', speedReason='接入口待核实')
    if not match:
        return
    d, p, address, seen = match
    row.update(deviceId=d['id'], device=d.get('name'), port=p.get('name'), index=str(p['index']),
               lldpAt=seen, basis='LLDP 与 AP 地址匹配' if address else 'LLDP 唯一同名线索')
    at = epoch(d.get('seenAt'))
    if d.get('retained') or not fresh(at, now):
        row['speedReason'] = '交换机采样缺测或已过期'
        return
    recent = speeds.get((d.get('seriesKey'), p.get('key')), [])
    key = peer_key(address)
    if (recent and recent[0][0] == at and recent[0][1] is not None
            and recent[0][1] != key):
        row['speedReason'] = '接入设备已变化，等待新采样'
        return
    if fresh(epoch(d['power'].get('at') or d['seenAt']), now):
        row['watts'] = p.get('watts')
    row['link'] = p.get('link')
    speed = live_speed(p)
    if speed is None:
        row['speedReason'] = '未确认链路在线' if row['link'] != 1 else '未取得协商速率'
        return
    row.update(speed=speed, speedAt=at, slow=speed < 1000, speedReason=None)
    if not address:
        return
    # Require the same observed MAC in both polls. Never infer prior occupancy
    # from a current LLDP lookup or compare through a missing/down interval.
    if len(recent) < 2 or recent[0] != (at, key, speed):
        return
    before, peer, previous = recent[1]
    if peer == key and previous is not None and 0 < at - before <= MAX_GAP:
        row.update(previousSpeed=previous, previousSpeedAt=before, downgraded=speed < previous)


def summarize(db, wireless, telemetry, relations, now):
    now = int(now)
    timelines, speeds = history(db, now)
    aps = [(c, ap) for c in wireless.get('controllers', []) for ap in c.get('aps', [])]
    bindings = port_map(telemetry.get('devices', []), neighbors(relations, now), aps)
    rows = []
    for i, (c, ap) in enumerate(aps):
        at = ap.get('seenAt') or c.get('seenAt')
        live = (not c.get('retained') and not ap.get('retained') and
                fresh(epoch(c.get('seenAt')), now) and fresh(epoch(at), now))
        timeline = timelines.get((c.get('seriesKey'), ap['id']), [])
        row = dict(id=ap['id'], controller=c.get('name'), controllerId=c.get('id'),
                   name=ap.get('name'), model=ap.get('model'), mac=ap.get('mac'), seenAt=at,
                   eventType='leftRun' if c.get('kind') == 'h3c-ac' else 'offline',
                   state=ap.get('state'), online=observed_online(c, ap) if live else None,
                   clients=ap.get('clients') if live else None, **transitions(timeline))
        attach(row, bindings.get(i), speeds, now)
        rows.append(row)
    return dict(generatedAt=datetime.fromtimestamp(now).astimezone().isoformat(timespec='seconds'), rows=rows)
