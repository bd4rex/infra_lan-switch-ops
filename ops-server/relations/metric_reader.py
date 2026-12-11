"""Bounded, read-only multi-column walks, with quality retained per field."""
import time
from snmp_read import Reader, ReadError, arcs, text_value


class MetricReader(Reader):
    def columns(self, fields, limit=5000):
        output = {name: {} for name in fields}
        quality = {name: 'unavailable' for name in fields}
        names = list(fields)
        for offset in range(0, len(names), 8):
            active = names[offset:offset+8]
            roots = {n: arcs(fields[n]['oid']) for n in active}
            cursors = dict(roots)
            while active:
                try:
                    values = self.request([cursors[n] for n in active], 'bulk', 10)
                except ReadError:
                    # A device may reject multi-varbind GETBULK; use the validated existing walker.
                    for n in active:
                        if self.deadline is not None and time.monotonic() >= self.deadline:
                            quality[n] = 'partial' if output[n] else 'unavailable'
                            continue
                        rows, status = self.column(roots[n], limit=limit)
                        output[n].update(rows)
                        quality[n] = status
                    break
                if not values:
                    break
                ended = set()
                for i, (oid, value) in enumerate(values):
                    n = active[i % len(active)]
                    if n in ended:
                        continue
                    root = roots[n]
                    if value is None or oid[:len(root)] != root:
                        ended.add(n)
                        quality[n] = 'complete' if output[n] else 'empty-or-unsupported'
                    elif oid <= cursors[n]:
                        ended.add(n)
                        quality[n] = 'partial' if output[n] else 'unavailable'
                    else:
                        output[n][oid[len(root):]] = value
                        cursors[n] = oid
                        quality[n] = 'partial'
                        if len(output[n]) >= limit:
                            ended.add(n)
                            quality[n] = 'limited'
                active = [n for n in active if n not in ended]
        return output, quality


def public_value(value, spec):
    syntax = spec.get('syntax', '')
    if isinstance(value, bytes):
        if any(t in syntax for t in ('MacAddress', 'PhysAddress')) and len(value) == 6:
            return value.hex(':')
        if 'LacpState' in syntax or syntax.startswith('BITS'):
            return '0x' + value.hex()
        return value.decode('utf-8', 'replace').replace('\x00', '')[:250]
    return value


def group(reader, spec):
    fields = spec['fields']
    if spec.get('scalar'):
        values, quality = {}, {}
        for name, field in fields.items():
            try:
                value = reader.get(field['oid'])
                quality[name] = 'complete' if value is not None else 'empty-or-unsupported'
                if value is not None:
                    values[name] = {(): value}
            except ReadError:
                quality[name] = 'unavailable'
        raw = values
    else:
        raw, quality = reader.columns(fields, limit=spec.get('limit', 5000))
    indexes = sorted({i for values in raw.values() for i in values})
    rows = [{'index': '.'.join(map(str, i)), 'values': {name: public_value(values[i], fields[name]) for name, values in raw.items() if i in values}} for i in indexes]
    status = 'complete' if rows and all(s in ('complete', 'empty-or-unsupported') for s in quality.values()) else 'partial' if rows else 'empty-or-unsupported' if all(s == 'empty-or-unsupported' for s in quality.values()) else 'unavailable'
    return {'label': spec['label'], 'module': spec['module'], 'status': status, 'fields': {n: {k: v for k, v in field.items() if k != 'oid'} for n, field in fields.items()}, 'quality': quality, 'rows': rows}
