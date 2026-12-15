"""Read the current VLAN PortLists (RFC 4363) and base STP tree (RFC 4188).

The caller owns the target, deadline and observation timestamp. A positive
membership may be reported from a partial walk. Exclusion requires a complete
port view AND a VLAN present in the observed 'vlans' range.
"""
from collections import Counter
import time

from snmp_read import ReadError


BRIDGE = '1.3.6.1.2.1.17.'
BR_PORT_IF = BRIDGE + '1.4.1.2'
PVID = BRIDGE + '7.1.4.5.1.1'
EGRESS = BRIDGE + '7.1.4.2.1.4'
UNTAGGED = BRIDGE + '7.1.4.2.1.5'
STP_STATE = BRIDGE + '2.15.1.3'
STP_COST = BRIDGE + '2.15.1.5'
STP_COST32 = BRIDGE + '2.15.1.11'
ROOT_ID = BRIDGE + '2.5'
ROOT_COST = BRIDGE + '2.6'
ROOT_PORT = BRIDGE + '2.7'
STATES = {1: 'disabled', 2: 'blocking', 3: 'listening', 4: 'learning',
          5: 'forwarding', 6: 'broken'}


def _integer(value, low, high):
    return type(value) is int and low <= value <= high


def _append(spans, first, last):
    if spans and spans[-1][1] + 1 == first:
        spans[-1] = (spans[-1][0], last)
    else:
        spans.append((first, last))


def _ranges(spans):
    return ','.join(str(a) if a == b else f'{a}-{b}' for a, b in spans)


def _runs(egress, untagged):
    """Decode identical consecutive PortLists just once per mapped port."""
    spans, marks = [], []
    for vid in sorted(egress.keys() | untagged.keys()):
        _append(spans, vid, vid)
        e, u = egress.get(vid), untagged.get(vid)
        if marks and marks[-1][1] + 1 == vid and marks[-1][2:] == (e, u):
            marks[-1] = (marks[-1][0], vid, e, u)
        else:
            marks.append((vid, vid, e, u))
    return spans, marks


def _bindings(bridge, device):
    # A bridge may use multiple circuits for one ifIndex. Neither the ifIndex
    # nor its display name can distinguish those circuits.
    interfaces = {}
    for p in device.get('interfaces', {}).get('rows', []):
        index = str(p.get('index'))
        interfaces[index] = p if index not in interfaces else None
    counts = Counter(v for v in bridge.values() if _integer(v, 1, 2**31-1))
    result = {}
    for key, index in bridge.items():
        if (len(key) != 1 or not _integer(key[0], 1, 65535)
                or not _integer(index, 1, 2**31-1) or counts[index] != 1):
            continue
        p = interfaces.get(str(index))
        if p:
            result[key[0]] = dict(bridgePort=key[0], index=str(index), name=p.get('name'))
    return result


def _port_lists(rows, quality, field):
    values, unfiltered = {}, set()
    for index, mask in rows.items():
        if (len(index) != 2 or not _integer(index[0], 0, 2**32-1)
                or not _integer(index[1], 1, 4094)):
            # VlanIndex can include device-local identifiers outside 802.1Q.
            quality[field] = 'partial'
            continue
        mark, vlan = index
        if mark == 0:
            unfiltered.add(vlan)
        if (not isinstance(mask, bytes) or not mask
                or (vlan in values and values[vlan] != mask)):
            # TimeFilter is a query index, not a version to sort by recency.
            values[vlan] = None
            quality[field] = 'partial'
        else:
            values[vlan] = mask
    if values.keys() - unfiltered:
        quality[field] = 'partial'
    return values


def _membership(port, rows, complete):
    # PortList bit zero is the high bit in the first octet for bridge port 1.
    offset, bit = divmod(port['bridgePort'] - 1, 8)
    mask = 0x80 >> bit
    egress, untagged = [], []
    e_ok, u_ok = complete
    for first, last, e, u in rows:
        have_e = e is not None and offset < len(e)
        have_u = u is not None and offset < len(u)
        if not have_e:
            e_ok = False
        if not have_u:
            u_ok = False
        if have_u and u[offset] & mask:
            if have_e and not e[offset] & mask:
                # Contradictory observations cannot establish membership.
                e_ok = u_ok = False
                continue
            _append(untagged, first, last)
        if have_e and e[offset] & mask:
            _append(egress, first, last)
    port.update(egress=_ranges(egress) if egress or e_ok else None,
                untagged=_ranges(untagged) if untagged or u_ok else None,
                egressComplete=e_ok, untaggedComplete=u_ok)


def _root_id(raw):
    if (isinstance(raw, bytes) and len(raw) == 8
            and raw[2:] != bytes(6) and not raw[2] & 1):
        return raw[:2].hex() + '.' + raw[2:].hex(':')
    return None


def collect(reader, device):
    """Return JSON-ready observations. Never change the reader or its budget."""
    quality = {}

    def column(field, oid, limit=2048, repetitions=25):
        deadline = getattr(reader, 'deadline', None)
        if device.get('retained') or (deadline is not None and time.monotonic() >= deadline):
            quality[field] = 'deferred'
            return {}
        try:
            data, status = reader.column(oid, limit, repetitions)
        except (ReadError, OSError):
            data, status = {}, 'unavailable'
        quality[field] = 'unavailable' if not data and status == 'complete' else status
        return data

    def scalar(field, oid, parse):
        # Reader.column stops as 'limited' after the one requested .0 instance.
        raw = column(field, oid, 1, 1)
        value = parse(raw.get((0,)))
        if raw:
            quality[field] = 'complete' if value is not None else 'partial'
        return value

    bridge = column('bridge', BR_PORT_IF)
    bound = _bindings(bridge, device)
    if len(bound) != len(bridge):
        quality['bridge'] = 'partial'
    pvid = column('pvid', PVID) if bound else {}
    states = column('stp', STP_STATE) if bound else {}
    root_id = scalar('rootId', ROOT_ID, _root_id)
    root_port = scalar('rootPort', ROOT_PORT, lambda v: v if _integer(v, 0, 65535) else None)
    root_cost = scalar('rootCost', ROOT_COST, lambda v: v if _integer(v, 0, 2**31-1) else None)
    root_index = bound.get(root_port, {}).get('index')
    if root_port and not root_index:
        quality['rootPort'] = 'partial'

    rows = [bound[n] for n in sorted(bound)]
    vlans = []
    if bound:
        wide = column('stpCost32', STP_COST32)
        fallback = {}
        if any(not _integer(wide.get((n,)), 1, 200000000) for n in bound):
            fallback = column('stpCost16', STP_COST)
        # Leave the potentially large current-VLAN walks until last. Use
        # smaller batches for wide PortLists on stacked switches.
        repetitions = max(1, min(24, 1100 // (32 + (max(bound) + 7) // 8)))
        egress = _port_lists(column('egress', EGRESS, 8192, repetitions), quality, 'egress')
        untagged = _port_lists(column('untagged', UNTAGGED, 8192, repetitions), quality, 'untagged')
        vlans, marks = _runs(egress, untagged)
        complete = (quality['egress'] == 'complete', quality['untagged'] == 'complete')
        if quality['bridge'] != 'complete':
            complete = (False, False)
        for port in rows:
            key = (port['bridgePort'],)
            vid, state, cost = pvid.get(key), states.get(key), wide.get(key)
            if not _integer(cost, 1, 200000000):
                # The legacy value saturates at 65535; do not report it as exact.
                old = fallback.get(key)
                cost = old if _integer(old, 1, 65534) else None
            port.update(pvid=vid if _integer(vid, 1, 4094) else None,
                        stp=STATES.get(state) if type(state) is int else None, stpCost=cost)
            _membership(port, marks, complete)
        costs = sum(p['stpCost'] is not None for p in rows)
        if costs:
            quality['stpCost'] = 'complete' if costs == len(rows) else 'partial'
        elif quality['stpCost32'] == 'deferred':
            quality['stpCost'] = 'deferred'
        elif quality['stpCost32'] == quality.get('stpCost16') == 'empty-or-unsupported':
            quality['stpCost'] = 'empty-or-unsupported'
        else:
            quality['stpCost'] = 'unavailable'
        for field in ('egress', 'untagged', 'pvid', 'stp'):
            if quality[field] == 'complete' and any(
                    not p.get(field + 'Complete', p[field] is not None) for p in rows):
                quality[field] = 'partial'
    else:
        for field in ('pvid', 'stp', 'stpCost', 'egress', 'untagged'):
            quality[field] = 'deferred'
    required = ('bridge', 'pvid', 'stp', 'stpCost', 'egress', 'untagged',
                'rootId', 'rootPort', 'rootCost')
    if all(quality[f] == 'complete' for f in required):
        status = 'complete'
    elif rows or any(v is not None for v in (root_id, root_port, root_cost)):
        status = 'partial'
    elif all(s == 'deferred' for s in quality.values()):
        status = 'deferred'
    elif all(s in ('empty-or-unsupported', 'deferred') for s in quality.values()):
        status = 'empty-or-unsupported'
    else:
        status = 'unavailable'
    return dict(status=status, quality=quality, ports=rows, vlans=_ranges(vlans) or None,
                vlanCount=sum(b-a+1 for a,b in vlans) or None, stpScope='base', rootId=root_id,
                rootPort=root_port, rootIndex=root_index, rootCost=root_cost)
