"""Read-only evaluation of an administrator's inventory. No I/O or probing."""
from dataclasses import dataclass
from datetime import datetime
import ipaddress
import re
import time

_PATH = {'source', 'destination', 'protocol', 'service'}
_EVIDENCE = {'id', 'evidence', 'observedAt', 'expiresAt'}
_QUERY = _PATH | {'port'}
_RULE = _PATH | _EVIDENCE | {'priority', 'action', 'ports'}
_CONFIRMATION = _QUERY | _EVIDENCE | {'result'}
_Address = ipaddress.IPv4Address | ipaddress.IPv6Address | ipaddress.IPv4Network | ipaddress.IPv6Network


def _text(value, field, limit=80):
    if not isinstance(value, str) or not value.strip() or len(value) > limit or not value.isprintable():
        raise ValueError(f'{field} 必须是 1 至 {limit} 个可打印字符')
    return value.strip()


def _address(value, network=False):
    text = _text(value, '地址')
    if '%' not in text:
        try:
            if not network:
                return ipaddress.ip_address(text)
            if re.fullmatch(r'[^/]+/(?:0|[1-9][0-9]{0,2})', text):
                return ipaddress.ip_network(text, strict=True)
        except ValueError:
            pass
    raise ValueError('规则必须填写网络地址和 CIDR 前缀' if network else '请填写完整的单个 IP 地址')


def _port(value):
    if isinstance(value, str) and re.fullmatch(r'[1-9][0-9]{0,4}', value):
        value = int(value)
    if type(value) is not int or not 1 <= value <= 65535:
        raise ValueError('目标端口必须是 1 至 65535 的整数')
    return value


def _ranges(value):
    if not isinstance(value, list) or not value:
        raise ValueError('ports 必须列出至少一个目标端口或范围')
    ranges = []
    for item in value:
        if isinstance(item, str) and '-' in item:
            first, last = map(_port, item.split('-', 1))
            if first > last:
                raise ValueError('目标端口范围起点大于终点')
        else:
            first = last = _port(item)
        ranges.append((first, last))
    return tuple(ranges)


def _stamp(value):
    if isinstance(value, str) and re.fullmatch(
            r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?'
            r'(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])', value):
        try:
            return datetime.fromisoformat(value).timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    raise ValueError('证据时间需包含日期、时间和明确时区')


def _route(item, rule=False):
    if not isinstance(item, dict):
        raise ValueError('路径条件必须是对象')
    source = _address(item.get('source'), rule)
    destination = _address(item.get('destination'), rule)
    if source.version != destination.version:
        raise ValueError('源地址和目标地址必须使用相同的 IP 版本')
    protocol = _text(item.get('protocol'), '协议').lower()
    port = item.get('ports' if rule else 'port')
    if protocol == 'icmp':
        if port not in (None, ''):
            raise ValueError('ICMP 不使用端口')
        port = None
    elif protocol in ('tcp', 'udp'):
        port = _ranges(port) if rule else _port(port)
    else:
        raise ValueError('协议只支持 TCP、UDP 和 ICMP')
    return source, destination, protocol, port


def _service(item, rule=False):
    value = item.get('service')
    if not rule and value in (None, ''):
        return ''
    value = _text(value, '业务名')
    if '*' in value and not (rule and value == '*'):
        raise ValueError('仅规则可用单独的 * 表示所有业务')
    return value


def _query(query):
    if not isinstance(query, dict) or query.keys() - _QUERY:
        raise ValueError('查询格式无效或包含不支持的字段')
    return (*_route(query), _service(query).casefold())


def validate_query(query):
    """Raise ValueError on invalid input without echoing submitted values."""
    _query(query)
    return query


@dataclass(frozen=True)
class _Entry:
    data: dict
    source: _Address
    destination: _Address
    protocol: str
    port: int | tuple | None
    observed: float
    expires: float

    def active(self, now):
        return self.observed <= now < self.expires

    def evidence(self):
        return {k: self.data[k] for k in ('id', 'evidence', 'observedAt', 'expiresAt')}

    def matches(self, route):
        src, dst, proto, port, service = route
        if self.protocol != proto:
            return False
        name = self.data['service'].casefold()
        if 'action' not in self.data:
            # A manual check only describes its exact host and service tuple.
            return (self.source, self.destination, self.port, name) == (src, dst, port, service)
        return (src in self.source and dst in self.destination
                and (port is None or any(lo <= port <= hi for lo, hi in self.port))
                and (not service or name in ('*', service)))


def _entries(items, rule):
    label = '规则' if rule else '人工确认'
    if not isinstance(items, list):
        raise ValueError(label + '必须使用数组')
    ids = set()
    entries = []
    for number, item in enumerate(items, 1):
        try:
            if not isinstance(item, dict) or item.keys() - (_RULE if rule else _CONFIRMATION):
                raise ValueError('格式无效或包含不支持的字段')
            key = _text(item.get('id'), '记录编号')
            if key in ids:
                raise ValueError('记录编号重复')
            ids.add(key)
            if rule:
                if type(item.get('priority')) is not int or item['priority'] < 0:
                    raise ValueError('priority 必须是非负整数')
                if item.get('action') not in ('allow', 'deny'):
                    raise ValueError('action 只支持 allow 和 deny')
            elif item.get('result') not in ('reachable', 'unreachable'):
                raise ValueError('result 只支持 reachable 和 unreachable')
            start, end = _stamp(item.get('observedAt')), _stamp(item.get('expiresAt'))
            if start >= end:
                raise ValueError('到期时间必须晚于证据时间')
            data = dict(item, id=key, service=_service(item, rule),
                        evidence=_text(item.get('evidence'), '依据', 160))
            entries.append(_Entry(data, *_route(item, rule), start, end))
        except ValueError as exc:
            raise ValueError(f'{label}第 {number} 条，{exc}') from None
    return entries


def _inventory(policy):
    if policy is None:
        raise ValueError('尚未登记访问策略清单')
    if (not isinstance(policy, dict) or policy.keys() - {'schema', 'rules', 'confirmations'}
            or type(policy.get('schema')) is not int or policy['schema'] != 1):
        raise ValueError('策略清单格式无效或版本不支持')
    return _entries(policy.get('rules'), True), _entries(policy.get('confirmations', []), False)


def validate(policy):
    """Validate the complete inventory. A broken earlier rule must never be silently skipped."""
    _inventory(policy)
    return policy


def summarize(policy, now=None):
    """Return counts and service labels only. Never expose the list of paths."""
    now = time.time() if now is None else now
    try:
        rules, facts = _inventory(policy)
    except ValueError as exc:
        return dict(configured=policy is not None, valid=False, rules=0, activeRules=0,
                    confirmations=0, activeConfirmations=0, services=[], reason=str(exc))
    services = {r.data['service'].casefold(): r.data['service'] for r in rules + facts
                if r.data['service'] not in ('', '*')}
    return dict(configured=True, valid=True, rules=len(rules), activeRules=sum(r.active(now) for r in rules),
                confirmations=len(facts), activeConfirmations=sum(r.active(now) for r in facts),
                services=sorted(services.values(), key=str.casefold),
                reason='仅依据管理员登记的策略和人工记录' if rules or facts else '清单中暂无记录')


def _apply_rules(result, rules, route, now):
    matches = [entry for entry in rules if entry.matches(route)]
    if not matches:
        return
    # Check freshness only AFTER choosing the first matching priority. Stale
    # evidence for a narrow exception must not let a broad fallback win.
    priority = min(entry.data['priority'] for entry in matches)
    first = [entry for entry in matches if entry.data['priority'] == priority]
    if not route[-1] and any(entry.data['service'] != '*' for entry in first):
        result['reason'] = '匹配条件涉及指定业务，请填写业务名'
        return
    if len(first) != 1:
        result['reason'] = '同一优先级命中多条规则，顺序待核实'
        return
    entry = first[0]
    result.update(ruleId=entry.data['id'], evidence=entry.data['evidence'],
                  observedAt=entry.data['observedAt'], expiresAt=entry.data['expiresAt'])
    if entry.active(now):
        result.update(policy=entry.data['action'], reason='命中首条适用规则，依据在有效期内')
    else:
        result['reason'] = '首条适用规则的证据时间晚于当前时间' if now < entry.observed else '首条适用规则的依据已过期'


def _apply_facts(result, facts, route, now):
    matches = [entry for entry in facts if entry.matches(route)]
    if not matches:
        return
    active = [entry for entry in matches if entry.active(now)]
    if not active:
        result['confirmationReason'] = '没有处于有效期内的人工确认'
    elif len({entry.data['result'] for entry in active}) > 1:
        result['confirmationReason'] = '有效期内的人工确认结论相互矛盾'
    else:
        latest = max(active, key=lambda entry: entry.observed)
        result.update(confirmed=latest.data['result'], confirmation=latest.evidence(),
                      confirmationReason='采用相同地址、协议、端口和业务的最新有效人工记录')


def evaluate(policy, query, now=None):
    """Evaluate one directed path, never inferring a fact from a configured action."""
    result = dict(policy='unknown', confirmed='unknown', reason='未命中登记规则，默认动作未知',
                  confirmationReason='未找到对应的人工确认', ruleId=None, evidence=None,
                  observedAt=None, expiresAt=None, confirmation=None, conflict=False)
    try:
        route = _query(query)
        rules, facts = _inventory(policy)
    except ValueError as exc:
        result.update(reason=str(exc), confirmationReason=str(exc))
        return result
    now = time.time() if now is None else now
    _apply_rules(result, rules, route, now)
    _apply_facts(result, facts, route, now)
    result['conflict'] = (result['policy'], result['confirmed']) in (
        ('allow', 'unreachable'), ('deny', 'reachable'))
    return result
