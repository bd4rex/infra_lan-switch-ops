import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "relations"))
import evidence as ev
from snmp_read import Reader, ReadError, arcs
from topology import compose, stamp_section, peer_identity

A={"n":"LAB-CORE","ip":"192.0.2.1","role":"核心交换机"}
B={"n":"LAB-SW","ip":"192.0.2.2","role":"接入交换机"}
P={"n":"LAB-PRINT","ip":"192.0.2.21","role":"打印设备"}
T="2026-01-02T03:00:00+00:00"
OLD="2026-01-01T03:00:00+00:00"


def peer(local,remote,name,chassis,seen=T):
    return dict(localPort=local,localPortId=local,remotePort=remote,remotePortId=remote,remoteName=name,
                remoteChassis=chassis,kind="桥接设备",localNumber=7,remoteIndex=1,seenAt=seen,cycle=seen)


class RelationsTest(unittest.TestCase):
    def test_reciprocity_requires_both_ports_and_current_observations(self):
        a,b=map(ev.managed_id,(A,B))
        left=peer("GE1/0/8","GE1/0/24",B["n"],"4:bb")
        right=peer("GigabitEthernet1/0/24","GigabitEthernet1/0/8",A["n"],"4:aa")
        cache={a:{"lldp":{"chassis":"4:aa","peers":[left]}},b:{"lldp":{"chassis":"4:bb","peers":[right]}}}
        value=lambda:compose([A,B],[],cache,T,set(),[])
        model=value();self.assertEqual(len(model["edges"]),1)
        self.assertEqual(model["edges"][0]["observers"],[a,b]);self.assertEqual(model["edges"][0]["upper"],"a")
        right["remotePortId"]="GE1/0/99";self.assertEqual(value()["counts"]["reciprocal"],0)
        right.update(remotePortId="GigabitEthernet1/0/8",cycle=OLD,seenAt=OLD)
        self.assertEqual(value()["counts"]["reciprocal"],0)

    def test_matching_names_alone_do_not_promote_reciprocity(self):
        a,b=map(ev.managed_id,(A,B))
        cache={a:{"lldp":{"peers":[peer("1","2",B["n"],"")]}},
               b:{"lldp":{"peers":[peer("2","1",A["n"],"")]}}}
        model=compose([A,B],[],cache,T,set(),[])
        self.assertEqual(model["counts"]["reciprocal"],0)
        self.assertEqual({edge["confidence"] for edge in model["edges"]},{"单端邻居通告"})

    def test_unresolved_chassis_and_ambiguous_name_do_not_merge(self):
        ref={"id":"observer","scope":"default"}
        p=peer("1","2","duplicate","4:bb")
        id1,_=peer_identity(ref,p,{}, {("default","duplicate"):{"one","two"}},{"one":"4:aa"})
        self.assertNotIn(id1,("one","two"))
        id2,_=peer_identity(ref,p,{}, {("default","duplicate"):{"one"}},{"one":"4:aa"})
        self.assertNotEqual(id2,"one")

    def test_partial_table_keeps_previous_time_and_conflicts_have_no_identity(self):
        ix=lambda r:r["key"]
        old=stamp_section({},{"status":"complete","rows":[{"key":1},{"key":2}]},OLD,("rows",ix))
        got=stamp_section(old,{"status":"partial","rows":[{"key":1}]},T,("rows",ix))
        self.assertEqual({r["key"]:r["seenAt"] for r in got["rows"]},{1:T,2:OLD})
        same=stamp_section(got,{"status":"unavailable"},T,("rows",ix));self.assertEqual(same["rows"],got["rows"])
        x=ev.managed_id(P)
        rows={"default":[{"ip":P["ip"],"hardware":"080000000001","vlan":3}]}
        keys,conflicts=ev.scoped_macs([P],{x:{"hardware":"080000000002"}},rows)
        self.assertFalse(keys);self.assertEqual(conflicts,{x})

    def test_fdb_mapping_uses_fid_and_bridge_ifindex(self):
        hw=bytes.fromhex("080000000003")
        class Fixture:
            deadline=None
            def column(self,oid,limit):
                return {(0,27):43},"complete"
            def request(self,oids):
                table={arcs(ev.Q_PORT)+(43,*hw):7,arcs(ev.Q_STATUS)+(43,*hw):3,
                       arcs(ev.BR_PORT_IF)+(7,):101,arcs(ev.IF_NAME)+(101,):b"GE1/0/22"}
                return [(o,table.get(o)) for o in oids]
        r=ev.fdb(Fixture(),{"leaf":{"scope":"default","vlan":27,"methods":["IF-MIB"],"mac":hw.hex()}},"default")
        self.assertEqual([(x["bridgePort"],x["ifIndex"],x["port"],x["vlan"]) for x in r["rows"]],[(7,101,"GE1/0/22",27)])

    def test_learning_on_an_uplink_is_never_a_direct_or_access_edge(self):
        a,b,p=map(ev.managed_id,(A,B,P))
        hit=dict(target=p,bridgePort=3,ifIndex=5,port="GE1/0/24",vlan=27,method="Q-BRIDGE-MIB",identityMethods=["IF-MIB"],seenAt=T)
        state={b:{"lldp":{"peers":[peer("GE1/0/24","1",A["n"],"4:aa")]},"fdb":{"rows":[hit]}},a:{"lldp":{"chassis":"4:aa"}}}
        model=compose([A,B],[P],state,T,set(),[])
        e=next(e for e in model["edges"] if e["kind"]=="fdb")
        self.assertTrue(e["transit"]);self.assertFalse(e["candidate"]);self.assertEqual(model["counts"]["located"],0)
        self.assertEqual(next(n for n in model["nodes"] if n["id"]==p)["importanceBasis"],"按角色建议")

    def test_reverse_only_neighbor_excludes_uplink_and_several_macs_exclude_shared_port(self):
        a,b,p=map(ev.managed_id,(A,B,P))
        other=dict(P,n="LAB-P2",ip="192.0.2.22");p2=ev.managed_id(other)
        def hit(target,port,num):
            return dict(target=target,bridgePort=num,ifIndex=num,port=port,vlan=7,method="Q-BRIDGE-MIB",identityMethods=["ARP"],seenAt=T)
        cache={a:{"lldp":{"peers":[peer("GE1/0/1","GE1/0/50",B["n"],"4:bb")]}},
               b:{"lldp":{"chassis":"4:bb","peers":[]},"fdb":{"rows":[hit(p,"GE1/0/50",50),hit(p,"GE1/0/8",8),hit(p2,"GE1/0/8",8)]}}}
        result=compose([A,B],[P,other],cache,T,set(),[])
        edges=[e for e in result["edges"] if e["kind"]=="fdb"]
        self.assertFalse(any(e["candidate"] for e in edges))
        upstream=next(e for e in edges if e["aPort"]=="GE1/0/50")
        self.assertEqual(upstream["via"],[a]);self.assertTrue(upstream["transit"])
        self.assertTrue(all(e["shared"] for e in edges if e["aPort"]=="GE1/0/8"))
        self.assertEqual(result["counts"]["fdbVisibleDevices"],2)

    def test_bulk_fallback_is_getnext_and_reports_partial_progress(self):
        calls=[]
        reader=Reader("192.0.2.1","example");root=(1,3,6,1)
        def query(names,op,reps):
            calls.append(op)
            if op=="bulk":raise ReadError("unsupported")
            if len(calls)==2:return [(root+(7,),3)]
            raise ReadError("timeout")
        reader.request=query
        self.assertEqual(reader.column(root),({(7,):3},"partial"))
        self.assertEqual(calls,["bulk","next","next"])


if __name__=="__main__":unittest.main()
