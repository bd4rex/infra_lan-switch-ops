"""No device I/O. Use fixture MACs and in-memory SNMP rows only."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'relations'),str(ROOT/'providers')]
from test_provider_evidence import row, compare, T1
from endpoint_search import build_index
import access_watch as watch
import position_history as pos
from evidence import IF_NAME, Q_PORT, Q_STATUS, BR_PORT_IF, VLAN_FDB, managed_id

class AccessCases(unittest.TestCase):
    def test_ambiguous_cannot_be_demoted_to_unique(self):
        nodes=dict(device=dict(id='device',name='example',category='基础设备',tier=2))
        report,rs,lookup,_,_=compare([row(),row(port='GE1/0/8')],[row()],dict(nodes=list(nodes.values())))
        self.assertEqual(rs[0]['locationStatus'],'多处接入口线索')
        self.assertFalse(list(pos.wired(dict(generatedAt=T1,devices=report),rs,build_index(lookup,T1)['records'],nodes,pos.epoch(T1))))

    def test_access_unique_and_conflicts(self):
        raw=dict(name='A',device='a',port='1',vlan=15,scope='s',mac='02:00:00:00:00:01',key='k',at=T1)
        now=pos.epoch(T1)
        previous={'records':[dict(raw,at='2026-12-11T08:53:00+08:00')]}
        self.assertTrue(watch.correlate([dict(raw)],previous,[],{},now)[0]['stable'])
        self.assertFalse(watch.correlate([dict(raw)],dict(records=[raw]),[],{},now)[0]['stable'])
        for items in [[raw,dict(raw,key='b')],[dict(raw,vlan=None)]]:
            self.assertFalse(watch.correlate([dict(p) for p in items],previous,[],{},now)[0]['stable'])
        claims=[dict(raw,source='ARP',ip='192.0.2.4'),dict(raw,source='ARP',mac='02:00:00:00:00:02',ip='192.0.2.4')]
        result=watch.correlate([dict(raw)],previous,claims,{},now)[0]
        self.assertTrue(result['ambiguous'])
        self.assertFalse(result['claims'][0]['verified'])

    def test_legacy_walk_stops_at_subtree_and_rejects_repeats(self):
        root=watch.arcs(Q_PORT)
        a,b=[(root+(i,2,0,0,0,0,i),5) for i in (2,1)]
        class Fixture:
            def request(self,*args):return [a,b,(watch.arcs(Q_STATUS),1)]
        self.assertEqual(watch.unordered(Fixture())[1],'complete')
        with patch.object(Fixture,'request',return_value=[a,b,a]):
            self.assertEqual(watch.unordered(Fixture())[1],'partial')

    def test_117_interfaces_and_non_identity_fid(self):
        target=dict(model='E',ip='192.0.2.4',n='E')
        port=dict(type=117,index='1',name='GE1',oper=1,seriesKey='P')
        d=dict(seriesKey='D',interfaces={'rows':[port]})
        idx=(4,2,0,0,0,0,1)
        class Fixture:
            def column(self,k,*_):
                return {Q_PORT:{idx:5},BR_PORT_IF:{(5,):1},VLAN_FDB:{(0,15):4}}[k],'complete'
        def exact(_,k,*args,**kw):return ({idx:3} if k==Q_STATUS else {(1,):b'GE1'}),True
        with patch.object(watch,'query_instances',side_effect=exact):
            self.assertEqual(watch.read_switch(Fixture(),target,d,set())[0][0]['vlan'],15)
            self.assertFalse(watch.read_switch(Fixture(),target,d,{(managed_id(target),'ge1')})[0])

    def test_old_ip_only_a_hint(self):
        x=dict(row(),ips=['192.0.2.6'])
        _,_,lookup,_,_=compare([x],[x])
        v=build_index(lookup,T1)['records'][0]
        self.assertEqual(v['claims'][0]['kind'],'hint')
        self.assertFalse(v['claims'][0]['verified'])
