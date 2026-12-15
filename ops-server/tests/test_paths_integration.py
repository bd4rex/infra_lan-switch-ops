"""Read-only network evidence. Synthetic documentation addresses, no network."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import sqlite3
import json
import tempfile
import time
from datetime import datetime
ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/'ui_server'),str(ROOT/'relations')]
import topology_api as api
import ap_health
from evidence import key
from test_ap_health import NOW, MAC, relations, device, iso


class Correlation(unittest.TestCase):
    def test_h3c_chassis_id_across_ethernet_name_and_conflicting_domains(self):
        c=dict(id='WX',name='wx',seriesKey='wx',kind='h3c-ac',seenAt=iso(NOW),
               aps=[dict(id='a',name='Hall',mac=MAC,online=True,state='run',seenAt=iso(NOW))])
        rel=relations()
        peer=key('neighbor','a','4:'+MAC.replace(':',''))
        rel['nodes']=[dict(id='WX',scope='a'),dict(id='S',scope='a'),
                      dict(id=peer,name='Hall',scope='a',role='路由设备')]
        edge=rel['edges'][0]
        edge.update(b=peer,bPort='Smartrate-Ethernet1/0/1')
        def row():
            return ap_health.summarize(None,dict(controllers=[c]),dict(devices=[device()]),rel,NOW)['rows'][0]
        self.assertEqual(row()['peerNodeId'],peer)
        self.assertEqual(row()['port'],'2')
        rel['nodes'][0]['scope']='b'
        self.assertIsNone(row()['deviceId'])
        rel['nodes'][0]['scope']='a'
        rel['edges'].append(dict(edge,b='ambiguous'))
        self.assertIsNone(row()['deviceId'])

    def test_report_evidence_only_matches_exact_directed_icmp(self):
        report=dict(source="192.0.2.1",rows=[dict(ip="192.0.2.2",online=True,smallSent=20,
                     smallMiss=1,largeSent=20,largeMiss=18,name='AP',at=iso(NOW))])
        q=dict(source='192.0.2.1',destination='192.0.2.2',protocol='icmp')
        self.assertEqual(api.ping_fact(report,q)['largeMiss'],18)
        self.assertEqual(api.ping_fact(report)['replies'],1)
        for different in [dict(q,protocol='tcp'),dict(q,destination='192.0.2.20'),
                          dict(q,source='192.0.2.2'),dict(q,service='intranet')]:
            self.assertIsNone(api.ping_fact(report,different))
        report['rows']*=2
        self.assertIsNone(api.ping_fact(report,q))

    def test_snmp_verified_service_is_fresh_directional_and_specific(self):
        sample=dict(name='D',collectorAddress='192.0.2.2',address='192.0.2.7',uptimeAt=iso(NOW),status='complete')
        q=dict(source='192.0.2.2',destination='192.0.2.7',protocol='udp',port=161)
        self.assertEqual(api.management_observations([sample],q,NOW)['name'],'D')
        self.assertIsNone(api.management_observations([dict(sample,retained=True)],q,NOW))
        self.assertIsNone(api.management_observations([sample],q,NOW+1201))
        for a in [dict(q,service='other'),dict(q,protocol='tcp'),dict(q,port=443),dict(q,source=q['destination'],destination=q['source'])]:
            self.assertIsNone(api.management_observations([sample],a,NOW))

    def test_stale_or_replaced_series_does_not_supply_membership(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)
            now=datetime.now().astimezone().isoformat()
            info=dict(id='x',seriesKey='old',seenAt=now,status='complete',ports=[{'name':'P'}])
            (p/'paths.json').write_text(json.dumps(dict(coverage=[info],routeStatus=[info],routes=[dict(deviceId='x',seenAt=now)])))
            with patch.object(api,'METRICS_DB',p/'db'),patch.object(api,'DATA',p),patch.object(api,'KEY_FILE',p/'key'), \
                    patch.object(api,'telemetry',return_value={'devices':[dict(id='x',seriesKey='new')]}), \
                    patch.object(api,'coverage',return_value={}):
                got=api.paths_view()
                self.assertEqual(got['coverage'][0]['ports'],[])
                self.assertFalse(got['routes'])
                self.assertFalse(got['policy']['configured'])


@unittest.skipUnless(sys.platform.startswith('linux'),'uses Linux task locking')
class Routes(unittest.TestCase):
    def test_route_index_mask_default_and_reject(self):
        from collect_paths import routes
        default=(0,)*9+(192,0,2,1)
        direct=(198,51,100,0,255,255,255,0,0,0,0,0,0)
        invalid=(198,51,100,0,255,0,255,0,0,0,0,0,0)
        class Fixture:
            def column(self,k,*args):
                col=int(k.rsplit('.',1)[1])
                return ({default:{5:7,6:4,7:3,11:5}[col],direct:{5:7,6:3,7:2,11:0}[col],invalid:5},'complete')
        res,state=routes(Fixture(),dict(id='D',interfaces=dict(rows=[dict(index='7',name='Vlan1')])), 'campus')
        self.assertEqual(state,'partial')
        self.assertEqual(len(res),2)
        self.assertEqual((res[0]['destination'],res[0]['interface'],res[0]['nextHop']),('0.0.0.0/0','Vlan1','192.0.2.1'))
        self.assertEqual((res[1]['destination'],res[1]['nextHop']),('198.51.100.0/24',None))
