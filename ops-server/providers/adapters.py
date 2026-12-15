"""GET-only adapters for the two local observers. Normalization discards user and credential fields."""

import ipaddress
import json
import re
from datetime import datetime
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("Asia/Shanghai")


class EvidenceError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *unused):
        return None


class LocalAPI:
    def __init__(self, port, token):
        self.base = f"http://127.0.0.1:{port}"
        self.token = token
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def get(self, path):
        if not path.startswith("/api/") or "://" in path or ".." in path:
            raise ValueError("invalid API path")
        req = Request(
            self.base + path,
            headers={"Authorization": "Bearer " + self.token, "Accept": "application/json"},
        )
        try:
            with self.opener.open(req, timeout=18) as res:
                raw = res.read(48 * 1024 * 1024 + 1)
            if len(raw) > 48 * 1024 * 1024:
                raise EvidenceError("单次 API 回执超过上限")
            return json.loads(raw)
        except HTTPError as err:
            raise EvidenceError("API HTTP " + str(err.code)) from err
        except (OSError, ValueError) as err:
            raise EvidenceError("API 未返回有效 JSON") from err


def timestamp(value):
    if not value:
        return None
    try:
        t = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=ZONE)
    return t.astimezone(ZONE).isoformat(timespec="seconds")


def valid_mac(value):
    value = str(value or "").strip().lower()
    if not re.fullmatch(
        r"(?:[0-9a-f]{12}|[0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{2}(?:-[0-9a-f]{2}){5}|[0-9a-f]{4}(?:[-.][0-9a-f]{4}){2})",
        value,
    ):
        return None
    value = re.sub("[-.:]", "", value)
    return value if value != "000000000000" and not int(value[:2], 16) & 1 else None


def vid(value):
    try:
        n = int(str(value))
    except (TypeError, ValueError):
        return None
    return n if 0 < n < 4095 else None


def address(value):
    try:
        v = ipaddress.ip_address(str(value))
    except ValueError:
        return None
    return str(v) if not (v.is_unspecified or v.is_multicast or v.is_loopback) else None


def label(value):
    if value is None:
        return ""
    return " ".join(str(value).replace("\x00", "").split())[:150]


def port_key(value):
    p = re.sub(r"\s+", "", label(value)).casefold()
    for a, b in (
        ("ten-gigabitethernet", "xge"),
        ("tengigabitethernet", "xge"),
        ("gigabitethernet", "ge"),
        ("bridge-aggregation", "bagg"),
        ("route-aggregation", "ragg"),
        ("port-channel", "po"),
    ):
        p = p.replace(a, b)
    return re.sub(r"^gi(?=\d)", "ge", p)


def truth(value):
    return value in (True, 1, "1", "t", "true", "yes")


def seq(data, key=None):
    if key is not None:
        if not isinstance(data, dict) or data.get("status") != "ok" or key not in data:
            raise EvidenceError("API 回执结构不符")
        data = data[key]
    if isinstance(data, dict):
        data = list(data.values())
    if not isinstance(data, list) or any(not isinstance(v, dict) for v in data):
        raise EvidenceError("API 回执没有记录列表")
    return data


def maybe(fn):
    try:
        return fn(), None
    except EvidenceError as err:
        return [], str(err)


def netdisco(api, seed, gateways):
    addr = quote(str(ipaddress.IPv4Address(seed["ip"])), safe="")
    base = "/api/v1/object/device/" + addr
    dev = api.get(base)
    if not isinstance(dev, dict) or address(dev.get("ip")) != seed["ip"]:
        raise EvidenceError("设备身份没有对齐")
    seen = timestamp(dev.get("last_macsuck"))
    if not seen:
        raise EvidenceError("平台尚无 MAC 学习表观测时间")
    raw = seq(api.get(base + "/nodes?active_only=true&port_context=true&include=ips,manufacturer"))
    ports, error = maybe(lambda: seq(api.get(base + "/ports")))
    port_metadata = {label(p.get("port")): p for p in ports}
    rows = []
    links = []
    own_macs = set()
    if valid_mac(dev.get("mac")):
        own_macs.add(valid_mac(dev["mac"]))
    for p in ports:
        pm = valid_mac(p.get("mac"))
        if pm:
            own_macs.add(pm)
        if p.get("remote_ip") or p.get("remote_id"):
            links.append(
                dict(
                    port=label(p.get("port")),
                    peerIp=address(p.get("remote_ip")),
                    peer=label(p.get("remote_id")),
                    peerPort=label(p.get("remote_port")),
                    protocol="Netdisco 邻居表",
                )
            )
    for x in raw:
        mac = valid_mac(x.get("mac"))
        port = label(x.get("port"))
        if not mac or not port or not truth(x.get("active")):
            continue
        ips = []
        ip_times = {}
        for a in x.get("ips") or []:
            if (
                not isinstance(a, dict)
                or not truth(a.get("active"))
                or address(a.get("router_last")) not in gateways
            ):
                continue
            ip = address(a.get("ip"))
            if ip and label(a.get("vrf")).casefold() in (
                "",
                "default",
                seed.get("scope", "default").casefold(),
            ):
                ips.append(ip)
                ip_times[ip] = timestamp(a.get('time_last'))
        manufacturer = x.get("manufacturer")
        vendor = label(manufacturer.get("company")) if isinstance(manufacturer, dict) else ""
        meta = port_metadata.get(port, {})
        wireless = label(dev.get("os")).casefold() == "arubaos" and label(meta.get("type")).lower().startswith("dot11")
        radio_match = re.fullmatch(r"(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\.(\d+)", port)
        rows.append(
            dict(
                mac=mac,
                vlan=vid(x.get("vlan")),
                port=port,
                at=timestamp(x.get("time_last")),
                first=timestamp(x.get("time_first")),
                ips=sorted(set(ips)), ipTimes=ip_times,
                vendor=vendor,
                attachment="wireless" if wireless else "ethernet",
                accessPoint=label(meta.get("name")) if wireless else None,
                radio=radio_match[1] if wireless and radio_match else None,
                inter=truth(x.get("port_is_uplink"))
                or truth(x.get("neighbor_is_device"))
                or bool(x.get("port_slave_of")),
            )
        )
    return dict(
        observedAt=seen,
        deviceAt=timestamp(dev.get("last_discover")),
        raw=len(raw),
        ports=len(ports) if not error else None,
        rows=rows,
        links=links,
        linkIssue=error,
        arp=[],
        arpIssue=None,
        ownMacs=sorted(own_macs),
    )


def librenms(api, seed, gateways):
    ip = quote(str(ipaddress.IPv4Address(seed["ip"])), safe="")
    base = "/api/v0/devices/" + ip
    device = seq(api.get(base), "devices")
    if len(device) != 1 or str(device[0].get("hostname")) != seed["ip"]:
        raise EvidenceError("设备身份没有对齐")
    seen = timestamp(device[0].get("last_discovered"))
    if not seen:
        raise EvidenceError("平台尚无设备发现时间")
    dev_id = str(device[0]["device_id"])
    portrows = seq(
        api.get(base + "/ports?columns=port_id,ifName,ifDescr,ifIndex,ifType,ifTrunk,ifPhysAddress"),
        "ports",
    )
    ports = {str(p["port_id"]): p for p in portrows if p.get("port_id") is not None}
    raw = seq(api.get(base + "/fdb"), "ports_fdb")
    neighbours, error = maybe(lambda: seq(api.get(base + "/links"), "links"))
    rows = []
    links = []
    arp = []
    arp_issue = None
    own = set()
    for p in portrows:
        value = valid_mac(p.get("ifPhysAddress"))
        if value:
            own.add(value)
    for x in raw:
        if str(x.get("device_id")) != dev_id:
            continue
        mac = valid_mac(x.get("mac_address"))
        port = ports.get(str(x.get("port_id")), {})
        name = label(port.get("ifName") or port.get("ifDescr"))
        if not mac or not name:
            continue
        trunk = label(port.get("ifTrunk")).lower() in ("trunking", "trunk", "on", "isl", "dot1q")
        rows.append(
            dict(
                mac=mac,
                vlan=vid(x.get("vlan")),
                port=name,
                at=timestamp(x.get("updated_at")),
                first=timestamp(x.get("created_at")),
                ips=[],
                vendor="",
                inter=trunk,
            )
        )
    for x in neighbours:
        if not truth(x.get("active")):
            continue
        p = ports.get(str(x.get("local_port_id")), {})
        links.append(
            dict(
                port=label(p.get("ifName") or p.get("ifDescr")),
                peerIp=None,
                peer=label(x.get("remote_hostname")),
                peerPort=label(x.get("remote_port")),
                protocol=label(x.get("protocol")) or "LibreNMS 邻居表",
            )
        )
    if seed["ip"] in gateways:
        arps, arp_issue = maybe(lambda: seq(api.get("/api/v0/resources/ip/arp/all?device=" + ip), "arp"))
        for x in arps:
            if str(x.get("device_id")) != dev_id:
                continue
            p = ports.get(str(x.get("port_id")), {})
            name = label(p.get("ifName") or p.get("ifDescr"))
            m = re.fullmatch(r"(?i)(?:vlan(?:-?interface|-?if)?|vl)\s*(\d+)", name)
            mac = valid_mac(x.get("mac_address"))
            a = address(x.get("ipv4_address"))
            if mac and a:
                # A successful discovery dates the device, not each ARP entry.
                source = next((f for f in ("last_seen", "last_seen_at", "updated_at")
                               if timestamp(x.get(f))), None)
                arp.append(
                    dict(
                        mac=mac,
                        ip=a,
                        vlan=vid(m[1]) if m else None,
                        context=label(x.get("context_name")),
                        at=timestamp(x.get(source)) if source else None,
                        timeSource=source,
                    )
                )
    return dict(
        observedAt=seen,
        deviceAt=seen,
        raw=len(raw),
        ports=len(ports),
        rows=rows,
        links=links,
        linkIssue=error,
        arp=arp,
        arpIssue=arp_issue,
        ownMacs=sorted(own),
    )
