"""Read relationship evidence only on explicitly registered SNMP management endpoints."""
import hashlib
import ipaddress
import ipaddress
import re
import time
from collections import defaultdict

from snmp_read import AgentError, ReadError, arcs, text_value

LLDP = "1.0.8802.1.1.2.1"
IF_NAME = "1.3.6.1.2.1.31.1.1.1.1"
IF_DESCR = "1.3.6.1.2.1.2.2.1.2"
PHYS = "1.3.6.1.2.1.2.2.1.6"
IP_IFINDEX = "1.3.6.1.2.1.4.20.1.2"
ARP = "1.3.6.1.2.1.4.22.1.2"
IP_PHYS = "1.3.6.1.2.1.4.35.1.4"
BR_PORT_IF = "1.3.6.1.2.1.17.1.4.1.2"
VLAN_FDB = "1.3.6.1.2.1.17.7.1.4.2.1.3"
Q_PORT = "1.3.6.1.2.1.17.7.1.2.2.1.2"
Q_STATUS = "1.3.6.1.2.1.17.7.1.2.2.1.3"
B_PORT = "1.3.6.1.2.1.17.4.3.1.2"
B_STATUS = "1.3.6.1.2.1.17.4.3.1.3"
SYS_NAME = "1.3.6.1.2.1.1.5.0"
SYS_DESCR = "1.3.6.1.2.1.1.1.0"
SYS_UP = "1.3.6.1.2.1.1.3.0"


def label(value):
    if value is None:
        return ""
    return " ".join(str(text_value(value)).replace("\x00", "").split())[:180]


def mac(value):
    if not isinstance(value, bytes) or len(value) != 6 or value == bytes(6) or value[0] & 1:
        return ""
    return value.hex()


def identifier(kind, value):
    if not isinstance(value, bytes) or not value or not isinstance(kind, int):
        return ""
    return str(kind) + ":" + value.hex()


def port_value(kind, value):
    if not isinstance(value, bytes) or not value:
        return ""
    if kind == 3:
        return "MAC " + value.hex(":") if len(value) == 6 else ""
    if kind == 4:
        if (value[0],len(value)) in ((1,5),(2,17)):
            return str(ipaddress.ip_address(value[1:]))
        return ""
    if kind not in (1,2,5,6,7):
        return ""
    try:
        port=value.decode("utf-8").strip()
    except UnicodeDecodeError:
        return ""
    return port[:180] if port and port.isprintable() else ""


def port_key(name):
    key = re.sub(r"\s+", "", name).lower()
    key = key.replace("ten-gigabitethernet", "xge").replace("tengigabitethernet", "xge").replace("gigabitethernet", "ge")
    return re.sub(r"\bgi(?=\d)", "ge", key)


def managed_id(device):
    return key("registered", device.get("scope","default"), device["ip"])


def key(*tokens):
    return hashlib.sha256("\x00".join(str(s) for s in tokens).encode()).hexdigest()[:22]


def individual(reader, names):
    """Collect independent optional scalars without losing required evidence."""
    try:
        return dict(reader.request(names))
    except ReadError:
        result = {}
        for n in names:
            try:
                result[arcs(n)] = reader.get(n)
            except ReadError:
                continue
        return result


def by_index(rows):
    out = defaultdict(dict)
    for idx, value in rows.items():
        if len(idx) >= 2:
            out[idx[1:]][idx[0]] = value
    return out


def peer_kind(caps):
    if not isinstance(caps, bytes) or not caps:
        return "未分类邻居"
    flags = caps[0]
    for mask, kind in ((16,"无线 AP"),(4,"IP 电话"),(8,"路由设备"),(32,"桥接设备"),(1,"终端")):
        if flags & mask:
            return kind
    return "未分类邻居"


def lldp(reader):
    ids = individual(reader, [SYS_NAME, LLDP+".3.1.0", LLDP+".3.2.0"])
    local = identifier(ids.get(arcs(LLDP+".3.1.0")), ids.get(arcs(LLDP+".3.2.0")))
    loc, local_status = reader.column(LLDP+".3.7.1", 2200)
    remote, status = reader.column(LLDP+".4.1.1", 6000)
    loc = by_index(loc)
    peers = []
    for idx, fields in by_index(remote).items():
        if len(idx) != 3:
            continue
        mark, number, remote_index = idx
        lp = loc.get((number,), {})
        local_id = port_value(lp.get(2), lp.get(3))
        remote_id = port_value(fields.get(6), fields.get(7))
        remote_chassis = identifier(fields.get(4), fields.get(5))
        remote_name = label(fields.get(9))
        if not (remote_chassis or remote_name or remote_id):
            continue
        peers.append(dict(localPort=local_id or label(lp.get(4)),
                          localNumber=number, remoteIndex=remote_index,
                          localPortId=local_id, remotePort=remote_id or label(fields.get(8)),
                          remotePortId=remote_id, remoteName=remote_name, remoteChassis=remote_chassis,
                          kind=peer_kind(fields.get(12) or fields.get(11)), timeMark=mark))
    return dict(status=status, portTable=local_status, sysName=label(ids.get(arcs(SYS_NAME))),
                chassis=local, peers=peers)


def endpoint(reader, target):
    base = individual(reader,[SYS_UP,SYS_DESCR,SYS_NAME])
    up = base.get(arcs(SYS_UP)); desc = label(base.get(arcs(SYS_DESCR)))
    if up is None and not desc and not base.get(arcs(SYS_NAME)):
        return dict(status="unavailable")
    idx = None
    try:
        idx = reader.get(IP_IFINDEX+"."+target["ip"])
        physical = reader.get(PHYS+"."+str(idx)) if type(idx) is int and idx > 0 else None
    except ReadError:
        physical = None
    return dict(status="complete", sysName=label(base.get(arcs(SYS_NAME))), hardware=mac(physical),
                ifIndex=idx if type(idx) is int else None)


def gateway_arp(reader, target_ips):
    rows,status=reader.column(ARP,9000,repetitions=35)
    modern = not rows
    if modern:
        rows,status=reader.column(IP_PHYS,9000,repetitions=35)
    matched=[]
    for idx,value in rows.items():
        if modern:
            if len(idx)!=7 or idx[1:3]!=(1,4):
                continue
            addr=idx[3:]
        else:
            if len(idx)!=5:
                continue
            addr=idx[1:]
        ip=".".join(map(str,addr))
        if ip in target_ips and mac(value):
            matched.append(dict(ip=ip,hardware=mac(value),ifIndex=idx[0]))
    interfaces={e["ifIndex"] for e in matched}
    names=individual(reader,[IF_NAME+"."+str(i) for i in interfaces]) if interfaces else {}
    for e in matched:
        desc=label(names.get(arcs(IF_NAME)+(e["ifIndex"],)))
        v=re.fullmatch(r"(?i)(?:vlan(?:-?interface|-?if)?|Vl)\s*(\d+)",desc)
        e["vlan"]=int(v[1]) if v and 0<int(v[1])<4095 else None
    return dict(status=status,matches=matched)


def scoped_macs(leaves, hosts, arp):
    """An ambiguous MAC/IP or two registered objects claiming a MAC cannot identify an endpoint."""
    claim=defaultdict(set); result={}; conflicts=set()
    for leaf in leaves:
        addr=leaf["ip"]; scope=leaf.get("scope","default"); ident=managed_id(leaf)
        own=hosts.get(ident,{}).get("hardware")
        cache=[r for r in arp.get(scope,[]) if r["ip"]==addr]
        macs={r["hardware"] for r in cache}
        if own:macs.add(own)
        if len(macs)>1:
            conflicts.add(ident)
        elif macs:
            hardware=next(iter(macs)); claim[scope,hardware].add(ident)
            vlans={r["vlan"] for r in cache if r.get("vlan")}
            if len(vlans)>1:
                conflicts.add(ident)
                continue
            methods=(["设备 SNMP / IF-MIB 自身接口"] if own else [])
            if cache:
                gateways=sorted({r.get("gateway","") for r in cache if r.get("gateway")})
                methods.append("网关 IP-MIB / ARP"+(" · "+"、".join(gateways) if gateways else ""))
            result[ident]=dict(mac=hardware,scope=scope,vlan=next(iter(vlans),None),methods=methods)
    for ids in claim.values():
        if len(ids)>1:conflicts.update(ids)
    return {i:v for i,v in result.items() if i not in conflicts}, conflicts


def exact_successors(reader, prefix, indexes):
    """Use one GETNEXT per predecessor, consuming only exact, increasing instances.

    Some legacy agents fail a multi-GET for an absent Q-BRIDGE instance.
    Requiring the exact variable binding prevents a neighbouring MAC from
    being mistaken for the requested one. A non-advancing response is a gap.
    """
    base = arcs(prefix)
    expected = [base + i for i in indexes]
    before = [o[:-1]+(o[-1]-1,) if o[-1] else o[:-1] for o in expected]
    rows = reader.request(before, 'next', 1)
    if len(rows) != len(expected):
        raise ReadError('incomplete successor response')
    found = {}
    for idx, start, goal, (oid, value) in zip(indexes, before, expected, rows):
        if oid <= start or value is None or oid < goal:
            raise ReadError('invalid successor order')
        if oid == goal:
            found[idx] = value
    return found


def vlan_ranges(values):
    spans=[]
    for number in sorted(set(values)):
        if spans and spans[-1][1]+1==number:
            spans[-1][1]=number
        else:
            spans.append([number,number])
    return spans


def gateway_networks(reader):
    """Map configured IPv4/mask pairs only to explicitly named VLAN interfaces."""
    indexes,if_quality=reader.column(IP_IFINDEX,2048)
    masks,mask_quality=reader.column('1.3.6.1.2.1.4.20.1.3',2048)
    keys={(i,) for i in indexes.values() if type(i) is int and i>0}
    names,ok=query_instances(reader,IF_NAME,keys)
    missing={key for key in keys if not names.get(key)}
    desc,ok2=query_instances(reader,IF_DESCR,missing)
    networks=[]
    for addr,idx in indexes.items():
        name=label(names.get((idx,)) or desc.get((idx,)))
        match=re.fullmatch(r'(?i)(?:vlan(?:-?interface|-?if)?|vl)\s*(\d+)',name)
        if not match or not 1<=int(match[1])<=4094 or len(addr)!=4:
            continue
        try:
            ip=ipaddress.IPv4Address(bytes(addr))
            if ip.is_unspecified or ip.is_loopback or ip.is_multicast:
                continue
            mask=masks.get(addr)
            subnet=ipaddress.IPv4Network((str(ip),str(mask)),strict=False) if mask else None
        except (ValueError,TypeError,OverflowError):
            continue
        networks.append(dict(vlan=int(match[1]),interface=name,address=str(ip),
                             network=str(subnet) if subnet else None))
    return dict(status='complete' if ok and ok2 and if_quality==mask_quality=='complete' and
                all(n['network'] for n in networks) else 'partial',rows=networks)


def query_instances(reader, prefix, indexes, *, batch_size=16, alternate=False, stats=None):
    values={}; complete=True
    keys=list(dict.fromkeys(indexes))
    pending=[keys[i:i+batch_size] for i in range(0,len(keys),batch_size)]
    extra=0
    while pending:
        batch=pending.pop(0)
        try:
            result=reader.request([arcs(prefix)+idx for idx in batch])
        except AgentError as err:
            if alternate and err.code == 5:
                try:
                    values.update(exact_successors(reader, prefix, batch))
                    if stats is not None:
                        stats['checkedByNext'] += len(batch)
                except ReadError:
                    complete = False
                continue
            # A legacy agent may reject an entire multi-GET for one absent instance.
            if err.code==2 and 1<=err.index<=len(batch):
                subset=batch[:err.index-1]+batch[err.index:]
                if subset and extra<32:
                    pending.insert(0,subset);extra+=1
                elif subset:complete=False
            elif err.code==1 and len(batch)>1 and extra<32:
                middle=len(batch)//2
                pending[0:0]=[batch[:middle],batch[middle:]];extra+=1
            else:complete=False
            continue
        except ReadError:
            if reader.deadline is not None and time.monotonic()>=reader.deadline:
                complete=False
                break
            if len(batch)>1 and extra<32:
                middle=len(batch)//2
                pending[0:0]=[batch[:middle],batch[middle:]]
                extra+=1
            else:
                complete=False
            continue
        if len(result)!=len(batch):
            complete=False
            continue
        for idx,(_,value) in zip(batch,result):
            if value is not None:values[idx]=value
    return values,complete


def fdb(reader, known, scope, model=''):
    known={k:v for k,v in known.items() if v["scope"]==scope}
    if not known:return dict(status="no-keys",rows=[])
    # A VLAN ID is not a filtering-database ID. Keep the mapping for the full
    # standard VLAN space, including additional TimeFilter versions.
    vtable,vquality=reader.column(VLAN_FDB,8192)
    stats=dict(targets=len(known),vlanRows=len(vtable),vlanStatus=vquality,checkedByNext=0)
    by_fdb=defaultdict(set)
    for idx,fid in vtable.items():
        if len(idx)==2 and 1<=idx[1]<=4094 and type(fid) is int:
            by_fdb[fid].add(idx[1])
    indexed={}; candidates=[]
    for ident,r in known.items():
        macidx=tuple(bytes.fromhex(r["mac"]))
        for fid,vlans in by_fdb.items():
            if r["vlan"] is None or r["vlan"] in vlans:
                indexed[(fid,)+macidx]=ident
    available={vid for vlans in by_fdb.values() for vid in vlans}
    excluded={ident for ident,item in known.items() if
              vquality=='complete' and available and item['vlan'] is not None and item['vlan'] not in available}
    stats.update(outsideVlan=len(excluded),vlanLookups=len(indexed),vlanRanges=vlan_ranges(available))
    ports,ok=query_instances(reader,Q_PORT,indexed,alternate=True,stats=stats)
    valid={k:v for k,v in ports.items() if type(v) is int and v>0}
    statuses,ok2=query_instances(reader,Q_STATUS,valid,alternate=True,stats=stats)
    for idx,port in valid.items():
        if statuses.get(idx)!=3:continue
        ident=indexed[idx]; vlan_set=by_fdb[idx[0]]
        candidates.append((ident,port,next(iter(vlan_set)) if len(vlan_set)==1 else None,"Q-BRIDGE-MIB"))
    found={r[0] for r in candidates}
    fallback={tuple(bytes.fromhex(v["mac"])):k for k,v in known.items() if k not in found and k not in excluded}
    stats.update(vlanHits=len(found),bridgeLookups=len(fallback))
    # These agents can return non-monotonic walks. Use bounded exact requests
    # even for negative lookups; never infer absence from an unordered walk.
    small=str(model).upper().startswith(('S5110','S5024','E552','E528'))
    legacy,ok3=query_instances(reader,B_PORT,fallback,batch_size=1 if small else 16)
    legacy={k:v for k,v in legacy.items() if type(v) is int and v>0}
    lstatus,ok4=query_instances(reader,B_STATUS,legacy)
    for idx,port in legacy.items():
        if lstatus.get(idx)==3:candidates.append((fallback[idx],port,None,"BRIDGE-MIB"))
    bridges,ok5=query_instances(reader,BR_PORT_IF,[(v[1],) for v in candidates])
    ifids={(v,) for v in bridges.values() if type(v) is int and v>0}
    names,ok6=query_instances(reader,IF_NAME,ifids)
    missing=ifids-set(names)
    desc,ok7=query_instances(reader,IF_DESCR,missing)
    result=[]
    for ident,bport,vlan,method in candidates:
        idx=bridges.get((bport,)); iface=label(names.get((idx,)) or desc.get((idx,)))
        result.append(dict(target=ident,bridgePort=bport,ifIndex=idx,port=iface,vlan=vlan,
                           method=method,identityMethods=known[ident]["methods"]))
    mapped=all(row['port'] for row in result)
    stats.update(hits=len({row['target'] for row in result}),unmapped=sum(not row['port'] for row in result))
    full=all((ok,ok2,ok3,ok4,ok5,ok6,ok7,mapped)) and vquality not in ("limited","partial","unavailable")
    reasons=[]
    if vquality in ("limited","partial","unavailable","empty-or-unsupported"):reasons.append("VLAN/FDB 对应表 "+vquality)
    if not (ok and ok2):reasons.append("VLAN 动态表部分未取得")
    if not (ok3 and ok4):reasons.append("默认桥接表部分未取得")
    if not (ok5 and ok6 and ok7 and mapped):reasons.append("接口映射部分未取得")
    return dict(status="complete" if full else "partial",rows=result,reason="；".join(reasons),coverage=stats)
