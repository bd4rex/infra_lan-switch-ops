"""Counter interpretation, independent of transport and filesystem."""
from math import isfinite


def valid(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value)


def counter_delta(previous, current, field, seconds, restarted=False, discontinuity=False):
    if not previous or not current or not valid(seconds) or not 1 <= seconds <= 1800:
        return None, '等待相邻有效样本'
    if restarted or discontinuity:
        return None, '设备重启或接口计数重置'
    a, b = previous.get(field), current.get(field)
    if not valid(a) or not valid(b):
        return None, '字段未取得'
    if b < a:
        return None, '计数回落，未推算回绕'
    return b - a, '有效差值'


def interface_rates(previous, current, seconds, restarted=False):
    reset = previous and previous.get('discontinuity') != current.get('discontinuity')
    current['rxBps'] = current['txBps'] = None
    reasons = []
    for source, target in [('inOctets', 'rxBps'), ('outOctets', 'txBps'), ('inErrors', 'deltaInErrors'), ('outErrors', 'deltaOutErrors'), ('inDiscards', 'deltaInDiscards'), ('outDiscards', 'deltaOutDiscards'), ('inBroadcast', 'deltaInBroadcast'), ('outBroadcast', 'deltaOutBroadcast'), ('inMulticast', 'deltaInMulticast'), ('outMulticast', 'deltaOutMulticast')]:
        delta, reason = counter_delta(previous, current, source, seconds, restarted, reset)
        if target.endswith('Bps') and delta is not None:
            # Only 64-bit octet fields are supplied; a dropped or reset sample never becomes traffic.
            value = delta * 8 / seconds
            speed = current.get('speedMbps')
            if valid(speed) and speed > 0 and value > speed * 1e6 * 1.05:
                value, reason = None, '差值超过接口速率，待核对'
            current[target] = round(value, 2) if value is not None else None
        else:
            current[target] = delta
        if source in ('inOctets', 'outOctets') and reason != '有效差值':
            reasons.append(reason)
    current['rateReason'] = '；'.join(dict.fromkeys(reasons)) or '有效差值'
    current['intervalSeconds'] = round(seconds, 2) if valid(seconds) else None
    speed = current.get('speedMbps')
    current['utilization'] = round(max(current['rxBps'], current['txBps']) / (speed * 1e6) * 100, 2) if valid(speed) and speed > 0 and all(valid(current[k]) for k in ('rxBps', 'txBps')) else None
    return current
