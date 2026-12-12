"""Bounded, read-only multi-column walks, with quality retained per field."""
import time
from snmp_read import Reader, ReadError, arcs, text_value


class MetricReader(Reader):
    def columns(self, fields, limit=5000, *, width=8, repetitions=10):
        output = {name: {} for name in fields}
        quality = {name: 'unavailable' for name in fields}
        names = list(fields)
        for offset in range(0, len(names), width):
            active = names[offset:offset+width]
            roots = {n: arcs(fields[n]['oid']) for n in active}
            cursors = dict(roots)
            batch_size = repetitions
            while active:
                try:
                    values = self.request([cursors[n] for n in active], 'bulk', batch_size)
                except ReadError:
                    # Resume at the last acknowledged cursor; never restart a large walk at full size.
                    if batch_size > 1 and (self.deadline is None or time.monotonic() < self.deadline):
                        batch_size = 1
                        continue
                    for n in active:
                        if self.deadline is not None and time.monotonic() >= self.deadline:
                            quality[n] = 'partial' if output[n] else 'unavailable'
                            continue
                        rows, status = self.column(roots[n], limit=limit, repetitions=min(repetitions, 4))
                        # column() starts at the root. Do not merge two walks:
                        # rows can disappear while retrying an association table.
                        if status == 'unavailable' and output[n]:
                            quality[n] = 'partial'
                        else:
                            output[n] = rows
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


def optical_quality(values):
    """Keep the raw device reply, and mark readings that must not be graphed."""
    invalid = {}
    for key, value in values.items():
        if not key.startswith(('hh3cTransceiver','hpicfXcvr')):
            continue
        if key.endswith(('SerialNumber','Serial','VendorName','Model')) and not str(value).strip():
            invalid[key]='设备返回空值'
        if key.endswith(('TXPower','RXPower','Temperature','Temp','TxPower','RxPower')):
            if not isinstance(value,(int,float)) or abs(value)>=2147483647:
                invalid[key]='设备未提供有效值'
            elif key.startswith('hpicf') and values.get('hpicfXcvrDiagnostics')!=1:
                invalid[key]='未确认支持 DOM'
            elif key.startswith('hh3c') and values.get('hh3cTransceiverDiagnostic')==2:
                invalid[key]='未启用数字诊断'
            elif value==-99999999:
                invalid[key]='无光信号'
    return invalid


def group(reader, spec, *, compact=False):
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
        raw, quality = reader.columns(fields, limit=spec.get('limit', 5000),
                                      width=2 if compact else 8, repetitions=2 if compact else 10)
    indexes = sorted({i for values in raw.values() for i in values})
    rows = [{'index': '.'.join(map(str, i)), 'values': {name: public_value(values[i], fields[name]) for name, values in raw.items() if i in values}} for i in indexes]
    if spec['key']=='entPhySensorEntry':
        for row in rows:
            v=row['values']
            if v.get('entPhySensorType')==8 and v.get('entPhySensorOperStatus')==1 and v.get('entPhySensorScale')==9 and v.get('entPhySensorPrecision')==0:
                if isinstance(v.get('entPhySensorValue'),int) and 0<v['entPhySensorValue']<160:
                    row['celsius']=v['entPhySensorValue']
                elif v.get('entPhySensorValue')==0:
                    row['unusable']={'entPhySensorValue':'原始读数 0，设备温度待核实'}
    if spec['key'] in ('hh3cTransceiverInfoEntry','hpicfXcvrInfoEntry'):
        for row in rows:
            row['unusable']=optical_quality(row['values'])
    status = 'complete' if rows and all(s in ('complete', 'empty-or-unsupported') for s in quality.values()) else 'partial' if rows else 'empty-or-unsupported' if all(s == 'empty-or-unsupported' for s in quality.values()) else 'unavailable'
    return {'label': spec['label'], 'module': spec['module'], 'status': status, 'fields': {n: {k: v for k, v in field.items() if k != 'oid'} for n, field in fields.items()}, 'quality': quality, 'rows': rows}
