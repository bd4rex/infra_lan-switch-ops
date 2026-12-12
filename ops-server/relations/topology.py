"""Separate topology evidence from tier labels and switch forwarding paths."""
from collections import defaultdict

from evidence import key, managed_id, port_key


def rank(role):
    for word, number in (("核心",0),("汇聚",1),("接入交换",2),("无线 AP",3),("打印",4),("电源",4),("电话",4),("终端",4)):
        if word in role:return number
    return None


def stamp_section(old, new, when, row_key=None):
    """A partial table cannot retire old rows or refresh their observation times."""
    status=new.get("status","unavailable")
    at=new.get("readAt") or when
    record=dict(old or {})
    record.update(status=status,attemptAt=when,reason=new.get("reason",""))
    if row_key and row_key[0]=="rows":
        record["coverage"]=new.get("coverage",{})
    if row_key is None:
        if status=="complete":
            record.update(new,observedAt=at)
        return record
    field,index=row_key
    if status in ("complete","partial","limited") and (new.get(field) or status=="complete"):
        kept={} if status=="complete" else {index(r):r for r in record.get(field,[])}
        for row in new.get(field,[]):
            kept[index(row)]=dict(row,seenAt=at,cycle=when)
        record[field]=list(kept.values());record["observedAt"]=at
    for name in ("sysName","chassis","portTable"):
        if new.get(name):record[name]=new[name]
    return record


def peer_identity(src, peer, chassis, names, local):
    scope=src.get("scope","default")
    cid=peer.get("remoteChassis","");name=peer.get("remoteName","").strip().casefold()
    by_chassis=chassis.get((scope,cid),set()) if cid else set()
    by_name=names.get((scope,name),set()) if name else set()
    if len(by_chassis)==1 and (not by_name or by_chassis==by_name):
        return next(iter(by_chassis)),"机箱标识"
    if not by_chassis and len(by_name)==1:
        candidate=next(iter(by_name)); known=local.get(candidate,"")
        if not cid or not known or cid==known:
            return candidate,"唯一登记系统名"
    # Locally assigned chassis IDs and duplicate names need an observer scope.
    if cid.startswith("4:") and not by_chassis:
        return key("neighbor",scope,cid),"邻居机箱标识"
    return key("neighbor",scope,src["id"],cid or name or peer["localNumber"],name or cid or peer["remoteIndex"]),"本观测端邻居标识"


def compose(infra, leaves, state, when, conflict, gateways, importance=None):
    importance=importance or {}
    nodes={}; sources=[]; registered={}; chassis=defaultdict(set); names=defaultdict(set); local={}
    for category,targets in (("基础设备",infra),("登记外设",leaves)):
        for target in targets:
            i=managed_id(target);registered[i]=target; saved=state.get(i,{})
            role=target.get("role") or "未登记角色"; scope=target.get("scope","default")
            source=saved.get("lldp" if category=="基础设备" else "device",{})
            n=dict(id=i,name=target["n"],role=role,category=category,vendor=target.get("vendor",""),
                   address=target["ip"],registeredAt=target.get("registeredAt"),tier=rank(role),seenAt=source.get("observedAt"),scope=scope,
                   discovery="SNMP / LLDP-MIB" if category=="基础设备" else "登记清单 + SNMP 系统组",
                   status=source.get("status","unavailable"),identityConflict=i in conflict,
                   importance=target.get("importance") if target.get("importance") in ("关键","重要","一般") else "待登记")
            entered=importance.get(i,importance.get(n["address"],target.get("importance")))
            suggestion=next((v for k,v in (("核心","关键"),("汇聚","重要"),("控制器","重要"),("电源","重要"),("打印","一般")) if k in role),None)
            if entered in ("关键","重要","一般"):
                n.update(importance=entered,importanceBasis="台账登记")
            elif suggestion:
                n.update(importance=suggestion,importanceBasis="按角色建议")
            else:n.update(importance="待登记",importanceBasis="待登记")
            nodes[i]=n
            for item in (n["name"],source.get("sysName")):
                if item:names[scope,item.strip().casefold()].add(i)
            local[i]=source.get("chassis","") or ("4:"+source["hardware"] if source.get("hardware") else "")
            if local[i]:chassis[scope,local[i]].add(i)
            if category=="基础设备":
                sources.append(dict(id=i,name=n["name"],lldp=source.get("status","unavailable"),
                                    fdb=saved.get("fdb",{}).get("status","unavailable"),
                                    fdbReason=saved.get("fdb",{}).get("reason",""),
                                    fdbCoverage=saved.get("fdb",{}).get("coverage",{}),
                                    fdbAt=saved.get("fdb",{}).get("observedAt"),
                                    observedAt=source.get("observedAt")))
    observations=[];transits=set();port_peers=defaultdict(set)
    for target in infra:
        i=managed_id(target); src=nodes[i]
        for peer in state.get(i,{}).get("lldp",{}).get("peers",[]):
            j,basis=peer_identity(src,peer,chassis,names,local)
            if i==j:continue
            if j not in nodes:
                kind=peer["kind"]
                nodes[j]=dict(id=j,name=peer["remoteName"] or ("未命名邻居 "+j[:7]),role=kind,category="邻居发现",
                              vendor="",address="",tier=rank(kind),scope=src["scope"],seenAt=None,
                              status="historical",discovery="LLDP 远端通告",identityConflict=False,importance="待登记")
            seen=peer["seenAt"];fresh=peer.get("cycle",seen)==when
            if j not in registered:
                if importance.get(j) in ("关键","重要","一般"):
                    nodes[j].update(importance=importance[j],importanceBasis="台账登记")
                nodes[j]["seenAt"]=max(nodes[j]["seenAt"] or "",seen)
                if fresh:nodes[j]["status"]="complete"
            a=peer["localPort"] or ("LLDP 本地号 "+str(peer["localNumber"])+"（接口待映射）")
            b=peer["remotePort"] or "对端端口未通告"
            observations.append(dict(a=i,b=j,aPort=a,bPort=b,ap=port_key(peer["localPortId"]),
                                     bp=port_key(peer["remotePortId"]),seenAt=seen,current=fresh,basis=basis))
            if fresh and peer["localPort"]:
                lp=(i,port_key(peer["localPort"]))
                port_peers[lp].add(j)
                if nodes[j]["category"]=="基础设备" or peer["kind"] in ("桥接设备","路由设备","无线 AP"):
                    transits.add(lp)
            # A one-sided LLDP advertisement still identifies the remote infrastructure port.
            if fresh and nodes[j]["category"]=="基础设备" and peer["remotePortId"]:
                rp=(j,port_key(peer["remotePortId"]))
                port_peers[rp].add(i)
                transits.add(rp)
    edges=[]; observed=set()
    reverse={(e["a"],e["b"],e["ap"],e["bp"]):e["seenAt"] for e in observations if e["current"] and e["ap"] and e["bp"] and e["basis"]=="机箱标识"}
    for e in observations:
        a,b=e["a"],e["b"]; ap=e["ap"];bp=e["bp"]
        both=e["current"] and e["basis"]=="机箱标识" and ap and bp and (b,a,bp,ap) in reverse
        signature=tuple(sorted(((a,ap),(b,bp)))) if both else (a,b,e["aPort"],e["bPort"],e["seenAt"])
        if signature in observed:continue
        observed.add(signature)
        ra,rb=nodes[a]["tier"],nodes[b]["tier"]
        orientation="unknown" if None in (ra,rb) else ("peer" if ra==rb else ("a" if ra<rb else "b"))
        edges.append(dict(a=a,b=b,aPort=e["aPort"],bPort=e["bPort"],kind="lldp",upper=orientation,
                          confidence="双方端口互证" if both else "单端邻居通告",observers=[a,b] if both else [a],
                          alsoAt=reverse.get((b,a,bp,ap)) if both else None,
                          methods=["SNMP / LLDP-MIB",e["basis"]],seenAt=e["seenAt"],current=e["current"],transit=False))
    occupants=defaultdict(set)
    for device in infra:
        sid=managed_id(device)
        for hit in state.get(sid,{}).get("fdb",{}).get("rows",[]):
            if hit.get("cycle",hit["seenAt"])==when:
                occupants[sid,hit["bridgePort"]].add(hit["target"])
    for target in infra:
        i=managed_id(target)
        for hit in state.get(i,{}).get("fdb",{}).get("rows",[]):
            j=hit["target"]
            if j not in nodes:continue
            if j in conflict and hit.get("cycle",hit["seenAt"])==when:continue
            p=hit["port"];transit=(i,port_key(p)) in transits or any(x in p.lower() for x in ("aggregation","port-channel","bagg","ragg","trunk","aggregate","trk"))
            others_on_port=port_peers.get((i,port_key(p)),set())-{j}
            # Another identified LLDP peer or several registered MAC identities make a shared direction.
            shared=len(occupants[i,hit["bridgePort"]])>1 or bool(others_on_port)
            candidate=bool(p) and nodes[i]["tier"]==2 and not transit and not shared and j not in conflict
            methods=[*hit.get("identityMethods",[]),hit["method"]+" 动态 MAC 表","BRIDGE-MIB / IF-MIB 端口映射" if p else "网桥端口号，接口映射缺失"]
            edges.append(dict(a=i,b=j,aPort=p or ("桥端口 "+str(hit["bridgePort"])+"（接口待映射）"),
                              bPort="终端侧接口待确认",kind="fdb",upper="a" if candidate else "unknown",methods=methods,
                              confidence="接入口候选" if candidate else ("设备互联口可见" if transit else "共享下游方向" if shared else "转发路径可见"),
                              transit=bool(transit),shared=bool(shared),via=sorted(others_on_port),
                              seenAt=hit["seenAt"],current=hit.get("cycle",hit["seenAt"])==when,vlan=hit.get("vlan"),candidate=candidate))
    candidates=defaultdict(set)
    for e in edges:
        if e.get("candidate") and e["current"]:
            candidates[e["b"]].add((e["a"],e["aPort"]))
    for e in edges:
        if e.get("candidate") and e["current"] and len(candidates[e["b"]])>1:
            e["confidence"]="多个接入口候选";e["ambiguous"]=True
    count=lambda pred:sum(1 for row in edges if pred(row))
    return dict(schema=1,observedAt=when,attempt=dict(at=when,status="completed"),
                nodes=list(nodes.values()),edges=edges,sources=sources,gateways=gateways,
                counts=dict(managed=len(infra),enrolled=len(leaves),responding=sum(nodes[managed_id(t)]["status"]=="complete" for t in leaves),
                            neighbors=sum(n["category"]=="邻居发现" and n["status"]=="complete" for n in nodes.values()),
                            lldp=count(lambda e:e["kind"]=="lldp" and e["current"]),
                            reciprocal=count(lambda e:e["confidence"]=="双方端口互证" and e["current"]),
                            fdb=count(lambda e:e["kind"]=="fdb" and e["current"]),
                            located=len(candidates),fdbVisibleDevices=len({e["b"] for e in edges if e["kind"]=="fdb" and e["current"]}),conflicts=len(conflict)))
