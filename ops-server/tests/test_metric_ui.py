import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'relations'))
sys.path.insert(0,str(ROOT/'providers'))
sys.path.insert(0,str(ROOT/'ui_server'))
from metric_math import interface_rates
from wireless_model import normalize_wireless
from endpoint_search import build_index
import topology_api

class CounterRules(unittest.TestCase):
    def test_bits_per_second_and_reset(self):
        a=dict(inOctets=2**60,outOctets=2**60,inErrors=9,outErrors=3,discontinuity=0)
        b=dict(a,inOctets=a['inOctets']+125000,outOctets=a['outOctets']+250000,inErrors=11,speedMbps=1000)
        rates=interface_rates(a,dict(b),10)
        self.assertEqual(rates['rxBps'],100000)
        self.assertEqual(rates['txBps'],200000)
        self.assertEqual(rates['deltaInErrors'],2)
        for changed in [dict(b,inOctets=1),dict(b,discontinuity=2)]:
            self.assertIsNone(interface_rates(a,changed,10)['rxBps'])
        self.assertIsNone(interface_rates(a,dict(b),10,True)['rxBps'])
        self.assertIsNone(interface_rates(a,dict(b),3600)['rxBps'])
    def test_missing_outbound_or_absurd_speed_is_not_zero(self):
        a=dict(inOctets=0,outOctets=0,discontinuity=0)
        b=dict(inOctets=10**12,speedMbps=1,discontinuity=0)
        v=interface_rates(a,b,60)
        self.assertIsNone(v['rxBps']);self.assertIsNone(v['txBps'])

class WirelessRetention(unittest.TestCase):
    def test_missing_partial_ap_does_not_become_offline(self):
        old={'aps':[{'id':'one','online':True,'name':'AP-1'}]}
        d={'kind':'h3c-ac','name':'AC','tables':{'hh3cDot11APObjectStatusEntry':{'status':'partial','rows':[]}},'seenAt':'2026-12-11T12:00:00+08:00'}
        v=normalize_wireless(d,old)
        self.assertIsNone(v['aps'][0]['online'])
        d['tables']['hh3cDot11APObjectStatusEntry']['status']='complete'
        self.assertIs(v:=normalize_wireless(d,old)['aps'][0]['online'],False)
    def test_failed_controller_does_not_keep_current_associations(self):
        old={'aps':[{'id':'one','online':True}],'stations':[{'id':'sta','associated':True}]}
        v=normalize_wireless({'kind':'aruba-ac','name':'AC','retained':True},old)
        self.assertIsNone(v['aps'][0]['online']);self.assertIsNone(v['stations'][0]['associated'])

class TopologyPersistence(unittest.TestCase):
    def test_scoped_layout_and_line_features_survive_save(self):
        with tempfile.TemporaryDirectory() as folder:
            old_root=topology_api.ROOT;topology_api.ROOT=Path(folder)
            try:
                graph={'nodes':[{'id':'core','name':'核心','icon':'layer3-switch'},{'id':'b','name':'楼宇'}],'edges':[{'id':'ab','a':'core','b':'b','medium':'fiber','feature':'楼宇上联'}],'layouts':{'backbone':{'core':{'x':123.5,'y':84}},'area:1号楼':{'core':{'x':42,'y':50}}},'confirmed':False}
                topology_api.save(graph,0)
                saved=topology_api.read_current()
                self.assertEqual(saved['layouts']['backbone']['core']['x'],123.5)
                self.assertEqual(saved['layouts']['area:1号楼']['core']['x'],42)
                self.assertEqual(saved['edges'][0]['medium'],'fiber')
                self.assertEqual(saved['nodes'][0]['icon'],'layer3-switch')
                graph['layouts']['backbone']['missing']={'x':1,'y':2}
                with self.assertRaises(ValueError):topology_api.validate(graph)
            finally:topology_api.ROOT=old_root
    def test_version_conflict_and_retained_structure(self):
        with tempfile.TemporaryDirectory() as folder:
            previous=topology_api.ROOT;topology_api.ROOT=Path(folder)
            try:
                graph={'nodes':[{'id':'a','name':'中文交换机 A'},{'id':'b','name':'Switch B'}],'edges':[{'id':'ab','a':'a','b':'b','aPort':'1','bPort':'2'}],'confirmed':True}
                first=topology_api.save(graph,0)
                self.assertEqual(len(topology_api.read_current()['nodes']),2)
                self.assertEqual(topology_api.read_current()['nodes'][0]['name'],'中文交换机 A')
                with self.assertRaises(FileExistsError):topology_api.save(graph,0)
                second=topology_api.save(graph,1)
                self.assertEqual(second['version'],2)
                self.assertTrue((Path(folder)/'history/version-000001.json').exists())
            finally:topology_api.ROOT=previous
    def test_dangling_edges_and_invalid_positions_rejected(self):
        with self.assertRaises(ValueError):topology_api.validate({'nodes':[{'id':'a'}],'edges':[{'id':'x','a':'a','b':'missing'}]})
        with self.assertRaises(ValueError):topology_api.validate({'nodes':[{'id':'a','x':float('nan')}],'edges':[]})
    def test_identity_export_projects_only_lookup_fields(self):
        result=build_index({'N-'+'a'*20:{'mac':'aabbcc112233','ips':['192.0.2.4','invalid'],'password':'must not export','vlan':12}},'time')
        self.assertEqual(result['records'][0]['mac'],'aa:bb:cc:11:22:33')
        self.assertNotIn('password',json.dumps(result))

if __name__=='__main__':unittest.main()
