"""Read-only collection boundary regressions. All observations are synthetic."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'relations'))
from metric_reader import MetricReader
from snmp_read import ReadError, AgentError, arcs
import evidence as ev


class ColumnQuality(unittest.TestCase):
    def test_retry_resumes_at_valid_cursor_and_does_not_claim_unseen_values(self):
        root=(1,3,6,1,4)
        calls=[]
        def response(names,op,reps):
            calls.append((names[0],reps))
            if len(calls)==1:
                return [(root+(1,),11)]
            if reps>1:
                raise ReadError('timeout')
            if names[0]==root+(1,):
                return [(root+(2,),12)]
            return [((1,3,6,1,5),0)]
        reader=MetricReader('192.0.2.1','example')
        with patch.object(reader,'request',side_effect=response):
            values,quality=reader.columns({'test':{'oid':root}})
        self.assertEqual(values['test'],{(1,):11,(2,):12})
        self.assertEqual(quality['test'],'complete')
        self.assertEqual(calls[2],(root+(1,),1))

    def test_slow_module_response_stays_bounded(self):
        roots=[(1,3,6,1,4,k) for k in range(1,6)]
        def reply(names,op,reps):
            self.assertLessEqual(len(names)*reps,4)
            return [(oid+(1,),2) if oid in roots else (oid[:-2]+(20,),None) for oid in names]
        reader=MetricReader('192.0.2.1','example')
        with patch.object(reader,'request',side_effect=reply):
            values,quality=reader.columns({str(i):{'oid':oid} for i,oid in enumerate(roots)},width=2,repetitions=2)
        self.assertTrue(all(v=='complete' for v in quality.values()))
        self.assertEqual(len(values),5)

class BridgeQuality(unittest.TestCase):
    target={'leaf':{'scope':'local','vlan':720,'mac':'020000001100','methods':['fixture']}}

    def test_long_map_and_legacy_error_retry_only_match_the_exact_mac(self):
        class Legacy:
            deadline=None
            def column(self,oid,limit):
                return {(0,i):2000+i for i in range(1,min(limit,1004))},'complete' if limit>=1003 else 'limited'
            def request(self,oids,op='get',reps=1):
                if op=='next':
                    return [(q+(0,),9) for q in oids]
                if oids[0][:len(arcs(ev.Q_PORT))]==arcs(ev.Q_PORT):
                    raise AgentError(5,1)
                fields={arcs(ev.Q_STATUS)+(2720,2,0,0,0,17,0):3,arcs(ev.BR_PORT_IF)+(9,):92,arcs(ev.IF_NAME)+(92,):b'GE92'}
                return [(o,fields.get(o)) for o in oids]
        result=ev.fdb(Legacy(),self.target,'local','E552')
        self.assertEqual(result['coverage']['vlanRows'],1003)
        self.assertEqual(result['coverage']['checkedByNext'],1)
        self.assertEqual(result['rows'][0]['port'],'GE92')
        self.assertEqual(result['rows'][0]['vlan'],720)
        self.assertEqual(result['status'],'complete')

    def test_unordered_agent_does_not_produce_a_false_negative_or_misattribution(self):
        class Device:
            def request(self,oids,op,reps):
                return [(q,2) for q in oids]
        with self.assertRaises(ReadError):
            ev.exact_successors(Device(),ev.Q_PORT,[(1,2,0,0,0,1,2)])
        class Following:
            def request(self,oids,op,reps):
                return [(q[:-1]+(q[-1]+2,),9) for q in oids]
        self.assertFalse(ev.exact_successors(Following(),ev.Q_PORT,[(1,2,0,0,0,1,2)]))

    def test_outside_vlan_requires_a_complete_map(self):
        class Device:
            deadline=None
            quality='complete'
            def column(self,oid,limit):return {(0,10):10},self.quality
            def request(self,oids):return [(o,None) for o in oids]
        reader=Device()
        result=ev.fdb(reader,self.target,'local')
        self.assertEqual(result['coverage']['outsideVlan'],1)
        self.assertEqual(result['coverage']['bridgeLookups'],0)
        reader.quality='limited'
        result=ev.fdb(reader,self.target,'local')
        self.assertEqual(result['status'],'partial')
        self.assertEqual(result['coverage']['bridgeLookups'],1)

    def test_missing_bridge_mapping_and_timeout_stay_partial(self):
        class Device:
            deadline=None
            def column(self,oid,limit):return {},'empty-or-unsupported'
            def request(self,oids):
                if oids[0][:len(arcs(ev.B_PORT))]==arcs(ev.B_PORT):return [(o,7) for o in oids]
                if oids[0][:len(arcs(ev.B_STATUS))]==arcs(ev.B_STATUS):return [(o,3) for o in oids]
                return [(o,None) for o in oids]
        device=Device()
        self.assertEqual(ev.fdb(device,self.target,'local')['status'],'partial')
        with patch.object(device,'request',side_effect=ReadError('timeout')):
            self.assertEqual(ev.fdb(device,self.target,'local')['status'],'partial')

class Optics(unittest.TestCase):
    def test_missing_and_unsupported_diagnostics_are_not_measurements(self):
        from metric_reader import optical_quality
        h={'hh3cTransceiverTemperature':2147483647,'hh3cTransceiverSerialNumber':' ',
           'hh3cTransceiverDiagnostic':1,'hh3cTransceiverCurRXPower':-1200}
        self.assertEqual(set(optical_quality(h)),{'hh3cTransceiverTemperature','hh3cTransceiverSerialNumber'})
        a={'hpicfXcvrDiagnostics':0,'hpicfXcvrTemp':0,'hpicfXcvrTxPower':-99999999}
        self.assertEqual(len(optical_quality(a)),2)
        a['hpicfXcvrDiagnostics']=1
        self.assertEqual(optical_quality(a),{'hpicfXcvrTxPower':'无光信号'})

class Scopes(unittest.TestCase):
    def test_gateway_addresses_join_by_index_and_vlan_interface_only(self):
        class Device:
            deadline=None
            def column(self,oid,limit):
                if oid==ev.IP_IFINDEX:
                    return {(192,0,2,1):15,(192,0,2,33):8},'complete'
                return {(192,0,2,1):'255.255.255.224',(192,0,2,33):'255.255.255.224'},'complete'
            def request(self,names):
                return [(o,b'Vlan-interface320' if o[-1]==15 else b'LoopBack0') for o in names]
        result=ev.gateway_networks(Device())
        self.assertEqual(result['rows'],[{'vlan':320,'interface':'Vlan-interface320',
                                         'address':'192.0.2.1','network':'192.0.2.0/27'}])
        self.assertEqual(ev.vlan_ranges([12,10,11,18,19,18]),[[10,12],[18,19]])

    def test_coverage_hides_unusable_optical_readings_and_client_identifiers(self):
        sys.path.insert(0,str(ROOT/'ui_server'))
        import topology_api as api
        import json
        rows=[dict(index='1',values=dict(hh3cTransceiverCurRXPower=2147483647,hh3cTransceiverCurTXPower=-521,serial='private'),
                   unusable={'hh3cTransceiverCurRXPower':'not available'})]
        data=dict(id='one',tables={'hh3cTransceiverInfoEntry':dict(rows=rows,status='complete',
           quality={key:'complete' for key in rows[0]['values']})})
        with patch.object(api,'telemetry',side_effect=lambda ident=None:data if ident else dict(devices=[data],generatedAt='now')):
            result=api.coverage()
        self.assertNotIn('private',json.dumps(result))
        mod=result['devices'][0]['optics'][0]
        self.assertEqual(mod['tx'],-5.21)
        self.assertIsNone(mod['rx'])

    def test_text_temperature_needs_an_explicit_unit(self):
        sys.path.insert(0,str(ROOT/'ui_server'))
        import topology_api as api
        field='wlsxSysExtInternalTemparature'
        self.assertEqual(api.controller_temperature({field:'30.00 degrees Celsius (NORMAL)'}),30)
        self.assertIsNone(api.controller_temperature({field:'30.00'}))
        self.assertIsNone(api.controller_temperature({field:'0 degrees Celsius'}))
