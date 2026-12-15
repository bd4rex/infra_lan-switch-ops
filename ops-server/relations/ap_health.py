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


def neighbors(relations, now, controllers=()):
    """Retain only unique, current, directly observed switch-to-peer bindings."""
    if not isinstance(relations, dict) or relations.get('attempt', {}).get('status') not in ('completed', 'partial'):
        return {}
    finished = relations.get('finishedAt') or relations.get('observedAt')
    if not fresh(epoch(finished), now, LLDP_LIVE):
        return {}
    nodes = {n['id']: n for n in relations.get('nodes', [])}
    ports = defaultdict(list)
    addresses = Counter()
    # Locally published neighbor IDs already encode (scope, chassis subtype, MAC).
    # Compare only registered APs. H3C APs advertise a port name instead of a port MAC.
    from evidence import key
    chassis = {}
    for c in controllers:
        scope = nodes.get(c.get('id'),{}).get('scope')
        if not scope or c.get('retained'):
            continue
        for ap in c.get('aps', []):
            hw = mac(ap.get('mac'))
            if hw and not ap.get('retained'):
                chassis[key('neighbor',scope,'4:'+hw)] = (scope,hw)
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
        hit = chassis.get(edge.get('b'))
        if hit and hit[0] == nodes.get(edge.get('a'),{}).get('scope'):
            if address and address != hit[1]:
                address, label = None, None
            elif not address and not labeled:
                address = hit[1]
        if address:
            addresses[address] += 1
        role = peer.get('role') or ''
        if not address and not re.search(r'(?<![a-z0-9])AP(?![a-z0-9])|无线接入点|access point', role, re.I):
            label = ''
        if (not peer or peer.get('identityConflict') or peer.get('category') == '基础设备' or
                re.search(r'打印机|IP 电话|printer', role, re.I) or
                nodes.get(local[0], {}).get('identityConflict') or edge.get('ambiguous') or
                (labeled and not address)):
            address = label = None
        # Even an unidentified second neighbor makes the port ambiguous.
        ports[local].append((address, label, at))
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


def save_speed(db, devices, relations=None, now=None, controllers=()):
    """Join the caller's transaction. Unknown speeds and peers break continuity."""
    now = int(time.time() if now is None else now)
    db.execute('''CREATE TABLE IF NOT EXISTS port_speed(
        device TEXT, port TEXT, at INTEGER, peer BLOB, speed REAL,
        PRIMARY KEY(device,port,at)) WITHOUT ROWID''')
    db.execute('CREATE INDEX IF NOT EXISTS port_speed_expiry ON port_speed(at)')
    # Keep the original five-column port_speed table writable by older collectors.
    # The primary key identifies the port poll. A neighbor poll is independent.
    db.execute('''CREATE TABLE IF NOT EXISTS port_speed_evidence(
        device TEXT, port TEXT, at INTEGER, seen INTEGER, cycle INTEGER,
        PRIMARY KEY(device,port,at)) WITHOUT ROWID''')
    db.execute('CREATE INDEX IF NOT EXISTS port_speed_evidence_expiry ON port_speed_evidence(at)')
    db.execute('DELETE FROM port_speed_evidence WHERE at < ?', (now - RETENTION,))
    db.execute('DELETE FROM port_speed WHERE at < ?', (now - RETENTION,))
    peers = neighbors(relations, now, controllers)
    cycle = None
    if peers:
        cycle = epoch(relations.get('observedAt') or relations.get('attempt',{}).get('at')
                      or relations.get('finishedAt'))
    evidence = []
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
            key = (d['seriesKey'], p['key'], at)
            inserted = db.execute('INSERT OR IGNORE INTO port_speed VALUES (?,?,?,?,?)',
                                  (*key, peer_key(peer), live_speed(p))).rowcount
            # A replay must never enrich a previous, unidentified port poll.
            if inserted and peer and cycle is not None:
                evidence.append((*key, seen, cycle))
    db.executemany('INSERT OR REPLACE INTO port_speed_evidence VALUES (?,?,?,?,?)', evidence)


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
        query = ('SELECT device,port,at,peer,speed,seen,cycle FROM port_speed '
                 'LEFT JOIN port_speed_evidence USING(device,port,at)' if 'port_speed_evidence' in tables else
                 'SELECT device,port,at,peer,speed,NULL,NULL FROM port_speed')
        for device, key, at, peer, speed, seen, cycle in db.execute(
                query+' WHERE at BETWEEN ? AND ? ORDER BY at DESC', (now - LIVE - MAX_GAP, now)):
            speeds[device, key].append((at, peer, speed, seen, cycle))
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
               peerVerified=False, peerAt=None, previousPeerAt=None,
               portAt=None, portSpeed=None, portDowngraded=False,
               previousPortSpeed=None, previousPortAt=None,
               basis='未取得唯一 LLDP 接入口', speedReason='接入口待核实')
    if not match:
        return
    d, p, address, seen = match
    row.update(deviceId=d['id'], device=d.get('name'), port=p.get('name'), index=str(p['index']),
               deviceKey=d.get('seriesKey'), portKey=p.get('key'),
               lldpAt=seen, basis='LLDP 与 AP 地址匹配' if address else 'LLDP 唯一同名线索')
    at = epoch(d.get('seenAt'))
    if d.get('retained') or not fresh(at, now):
        row['speedReason'] = '交换机采样缺测或已过期'
        return
    # The port has a real speed even when its occupant is unknown. Keep these
    # fields separate from AP-attributed readings and compare only adjacent polls.
    speed = live_speed(p)
    row.update(portAt=at,portSpeed=speed)
    recent = speeds.get((d.get('seriesKey'), p.get('key')), [])
    current = recent[0] if recent and recent[0][0] == at else None
    if current and current[2] == speed and speed is not None and len(recent)>1:
        before, _, previous, _, _ = recent[1]
        if previous is not None and 0 < at - before <= MAX_GAP:
            row.update(previousPortSpeed=previous, previousPortAt=before, portDowngraded=speed < previous)
    if not address:
        row['speedReason'] = '仅同名，未核实 AP 地址'
        return
    if not row['apCurrent']:
        row['speedReason'] = 'AP 采样缺测或已过期'
        return
    key = peer_key(address)
    if current and (current[1] != key or current[2] != speed):
        row['speedReason'] = '采样时未确认该 AP，等待新采样'
        return
    # A newer LLDP snapshot can corroborate a stored match. It cannot by
    # itself establish who occupied the port at an earlier time.
    sampled = current[3] if current else None
    if not fresh(sampled, at, LLDP_LIVE):
        sampled = seen if fresh(seen, at, LLDP_LIVE) else None
    if sampled is None:
        row['speedReason'] = '邻居观测晚于端口采样，等待新采样'
        return
    row.update(peerVerified=True, peerAt=sampled)
    if fresh(epoch(d['power'].get('at') or d['seenAt']), now):
        row['watts'] = p.get('watts')
    row['link'] = p.get('link')
    if speed is None:
        row['speedReason'] = '未确认链路在线' if row['link'] != 1 else '未取得协商速率'
        return
    row.update(speed=speed, speedAt=at, slow=speed < 1000, speedReason=None)
    if row['previousPortSpeed'] is None:
        return
    before, peer, previous, prior_seen, prior_cycle = recent[1]
    _, _, _, current_seen, current_cycle = current
    # LLDP runs less often than port polling. Two uses of the same cached
    # announcement confirm only a physical port change, never an AP downgrade.
    if peer != key or not fresh(prior_seen, before, LLDP_LIVE):
        return
    row['previousPeerAt'] = prior_seen
    if (fresh(current_seen,at,LLDP_LIVE) and before < current_seen
            and prior_cycle is not None and current_cycle is not None
            and prior_cycle < current_cycle):
        row.update(previousSpeed=previous, previousSpeedAt=before, downgraded=speed < previous)


def summarize(db, wireless, telemetry, relations, now):
    now = int(now)
    timelines, speeds = history(db, now)
    aps = [(c, ap) for c in wireless.get('controllers', []) for ap in c.get('aps', [])]
    bindings = port_map(telemetry.get('devices', []), neighbors(relations, now, wireless.get('controllers', [])), aps)
    evidence={(edge['a'],name(edge.get('aPort')),epoch(edge.get('seenAt'))):edge.get('b')
              for edge in (relations or {}).get('edges',[]) if edge.get('kind')=='lldp' and edge.get('current') is True}
    rows = []
    for i, (c, ap) in enumerate(aps):
        at = ap.get('seenAt') or c.get('seenAt')
        live = (not c.get('retained') and not ap.get('retained') and
                fresh(epoch(c.get('seenAt')), now) and fresh(epoch(at), now))
        timeline = timelines.get((c.get('seriesKey'), ap['id']), [])
        row = dict(id=ap['id'], controller=c.get('name'), controllerId=c.get('id'),
                   name=ap.get('name'), model=ap.get('model'), mac=ap.get('mac'), seenAt=at,
                   eventType='leftRun' if c.get('kind') == 'h3c-ac' else 'offline',
                   state=ap.get('state'), apCurrent=live, online=observed_online(c, ap) if live else None,
                   clients=ap.get('clients') if live else None, **transitions(timeline))
        attach(row, bindings.get(i), speeds, now)
        if row.get('peerVerified'):
            row['peerNodeId']=evidence.get((row.get('deviceId'),name(row.get('port')),row.get('lldpAt')))
        rows.append(row)
    return dict(generatedAt=datetime.fromtimestamp(now).astimezone().isoformat(timespec='seconds'), rows=rows)
