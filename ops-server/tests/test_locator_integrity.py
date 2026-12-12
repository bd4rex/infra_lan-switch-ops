"""Synthetic registration, ARP, access-port and controller evidence."""
from contextlib import closing
from pathlib import Path
import json
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'relations'), str(ROOT / 'providers')]
import position_history as pos
from wireless_model import normalize_wireless
from test_provider_evidence import MAC, SW, T, T1, aggregate, compare, librenms, platform, row

CLIENT = '02:00:00:00:00:01'
OTHER = '02:00:00:00:00:02'
OLD = '2025-01-01T09:00:00+08:00'
NOW = pos.epoch(T1)


def controller(kind='aruba-ac'):
    coverage = [dict(table=table, at=T1, status='complete', fields={f:'complete' for f in fields})
                for table,fields in pos.REQUIRED[kind].items()]
    coverage.append(dict(table='fans', status='unavailable'))
    station = dict(id='s', mac=CLIENT, associated=True, seenAt=T1, apId='ap',
                   apName='Hall', ssid='lab', vlan=15, bssid='02:00:00:00:11:01')
    ap = dict(id='ap', name='Hall', seenAt=T1, online=True)
    return dict(id='AC', name='AC', seenAt=T1, kind=kind, status='partial',
                aps=[ap], stations=[station], coverage=coverage)


class Positions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root/'relations').mkdir()
        (self.root/'relations/other-devices.json').write_text(
            json.dumps({'nodes':[dict(id='AC', scope='campus')]}))

    def test_partial_controller_accepts_both_families_and_rejects_only_bad_rows(self):
        for kind in pos.REQUIRED:
            c = controller(kind)
            c['stations'].extend([dict(c['stations'][0],mac=OTHER,apId='bad'),
                                  dict(c['stations'][0],mac=OTHER,retained=True)])
            rows = list(pos.observations([c], self.root, NOW))
            self.assertEqual(rows, [(CLIENT,NOW,'wifi','campus','AC','Hall','lab',15)])
            for t in c['coverage'][:-1]:
                t['status'] = 'partial'
                self.assertFalse(list(pos.observations([c],self.root,NOW)))
                t['status'] = 'complete'

    def test_unknown_scope_inactive_ap_or_missing_field_is_not_a_position(self):
        c = controller()
        c['coverage'][0]['fields']['wlanStaIsAssociated'] = 'empty-or-unsupported'
        no_scope = dict(controller(),id='unknown')
        offline = controller()
        offline['aps'][0]['online'] = False
        stale = controller()
        stale['coverage'][1]['at'] = OLD
        duplicate = controller()
        duplicate['aps'].append(dict(duplicate['aps'][0],id='2'))
        for sample in (c,no_scope,offline,stale,duplicate):
            self.assertFalse(list(pos.observations([sample],self.root,NOW)))

    def test_duplicate_bssid_cannot_overwrite_a_distinct_ap_mapping(self):
        def table(rows):
            return dict(fields={},status='complete',at=T1,
                        rows=[dict(index=key,values=values) for key,values in rows])
        tables = {
            'wlsxWlanAPEntry':table([('2.0.0.0.0.1',{}),('2.0.0.0.0.2',{})]),
            'wlsxWlanAPBssidEntry':table([('2.0.0.0.0.1.1.2.0.0.0.0.9',{}),
                                          ('2.0.0.0.0.2.1.2.0.0.0.0.9',{})]),
            'wlsxWlanStationEntry':table([('2.0.0.0.0.4',dict(wlanStaApBssid='02:00:00:00:00:09',
                                                               wlanStaIsAssociated=1))]),
        }
        result = normalize_wireless(dict(kind='aruba-ac',name='AC',tables=tables,seenAt=T1))
        self.assertIsNone(result['stations'][0]['apId'])

    def test_receipt_counts_actual_acceptances_and_rejections(self):
        c = controller()
        c['stations'].extend([dict(c['stations'][0],mac='invalid'),
                              dict(c['stations'][0],mac=OTHER,associated=False)])
        with patch.object(pos.time,'time',return_value=NOW):
            report = pos.capture(self.root,self.root,[c])
            repeated = pos.capture(self.root,self.root,[c])
        self.assertEqual((report['read'],report['accepted'],report['skipped']),(3,1,2))
        self.assertEqual(report['reasons'],{'invalid_mac':1,'association_invalid':1})
        self.assertEqual(repeated['reasons']['already_saved'],1)
        self.assertNotIn(CLIENT,json.dumps(report))

    def test_provider_alias_never_splits_a_native_management_scope(self):
        src = dict(pollStatus='ok', observedAt=T1, apiAt=T1)
        seed = dict(key='s',nativeId='n',sources={'netdisco':src,'librenms':src})
        feed = dict(generatedAt=T1,devices=[seed])
        loc = dict(seed='s',port='1',accessHint=True,reports=dict(netdisco=T1,librenms=T1))
        r = dict(id='e',scope='S-abcdef',locationStatus='唯一接入口线索',locations=[loc],vlan=15)
        args = (feed,[r],[dict(id='e',mac=CLIENT)])
        self.assertFalse(list(pos.wired(*args,{'n':dict(name='SW')},NOW)))
        wired, = pos.wired(*args,{'n':dict(name='SW',scope='campus')},NOW)
        self.assertEqual(wired[3],'campus')
        learned = (CLIENT,NOW,'learned','campus','SW','1','',15)
        with closing(sqlite3.connect(':memory:')) as db:
            pos.save(db,[wired,learned],NOW)
            rows = pos.lookup(db,CLIENT,NOW)
            self.assertEqual({r['kind'] for r in rows},{'wired','learned'})
            self.assertEqual(len({r['scope'] for r in rows}),1)
            self.assertNotIn('campus',json.dumps(rows))


class IdentityClock(unittest.TestCase):
    def test_registration_requires_current_independent_binding(self):
        for at,expected in [(T,'p'),(OLD,None)]:
            native = dict(finishedAt=at,nodes=[dict(id='p',scope='a',category='登记外设')])
            state = {'p':{'device':dict(status='complete',observedAt=at,hardware=MAC)}}
            r = compare([row()],[row()],native,state)[1][0]
            self.assertEqual(r['registeredId'],expected)
            self.assertEqual(r.get('identityAt'),T if expected else None)
        # Re-exporting a self-consistent obsolete cache cannot refresh a binding.
        cache = {'example':{'netdisco':platform([row(t=OLD)])}}
        cache['example']['netdisco'].update(apiAt=OLD,observedAt=OLD)
        r = aggregate([SW],cache,native,state,b'x'*32,as_of=T1)[1][0]
        self.assertIsNone(r['registeredId'])

    def test_arp_observation_is_not_the_device_discovery_time(self):
        class API:
            def get(self, path):
                if '/ports?' in path:
                    return dict(status='ok',ports=[dict(port_id=1,ifName='Vlan15')])
                if path.endswith('/fdb'):
                    return dict(status='ok',ports_fdb=[])
                if path.endswith('/links'):
                    return dict(status='ok',links=[])
                if '/arp/all?' in path:
                    return dict(status='ok',arp=[dict(device_id=7,port_id=1,mac_address=MAC,
                                                       ipv4_address='192.0.2.6',updated_at=at)])
                return dict(status='ok',devices=[dict(hostname=SW['ip'],device_id=7,last_discovered=T)])
        for at,usable in [(None,False),(OLD,False),(T,True)]:
            d = librenms(API(),SW,{SW['ip']})
            d.update(apiAt=T1,pollStatus='ok')
            cache = {'example':{'netdisco':platform([row()]),'librenms':d}}
            result = aggregate([SW],cache,{},{},b'x'*32)[2]
            claim = next(iter(result.values()))['claims'][0]
            self.assertEqual((claim['at'],claim['tableAt'],claim['verified']),(at,T1,usable))
        del d['arp'][0]['timeSource']
        legacy = aggregate([SW],cache,{},{},b'x'*32)[2]
        self.assertFalse(next(iter(legacy.values()))['claims'][0]['verified'])


@unittest.skipUnless(sys.platform.startswith('linux'),'access sampler requires flock')
class Access(unittest.TestCase):
    def test_access_receipt_includes_device_timing_and_deferred_window(self):
        import access_watch as w
        import quality
        target = dict(n='SW',role='接入交换机',ip='192.0.2.7',scope='campus')
        ident = w.managed_id(target)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = dict(infraTargets='fixture',baselineLock=str(root/'lock'),
                       output=str(root/'data/relations/other-devices.json'),credentialFile=str(root/'fixture'))
            (root/'fixture').write_text('example')
            (root/'collection.lock').touch()
            rel = dict(finishedAt=T1,attempt={'status':'completed'},nodes=[dict(id=ident,scope='campus')],
                       sources=[dict(id=ident,lldp='complete')])
            prior = {ident:dict(id=ident,seenAt=T1)}
            with patch.object(w,'read',side_effect=[prior,rel,{},{}]), \
                    patch.object(w,'registered',return_value=[target]), \
                    patch.object(w,'schedule_window',return_value=70), \
                    patch.object(w.time,'time',return_value=NOW), \
                    patch.object(w,'read_switch',return_value=([],0,'示例缺测')):
                report = w.collect(cfg,root,{})
            self.assertGreaterEqual(report['sources'][0]['elapsedMs'],0)
            self.assertEqual(report['sources'][0]['reason'],'示例缺测')
            with patch.object(w,'HERE',root), patch.object(w.os,'umask'), \
                    patch.object(w,'read',return_value={}), \
                    patch.object(w,'collect',side_effect=RuntimeError('baseline window')), \
                    patch.object(quality,'skipped') as skipped:
                w.main()
            skipped.assert_called_once_with(root/'metrics-state','access','基础巡检窗口让行')

    def test_other_scope_does_not_suppress_a_location_and_wrong_ip_owner_blocks_it(self):
        import access_watch as watch
        rec = dict(key='k',device='S',name='SW',scope='campus',mac=CLIENT,vlan=15,port='1',at=T1)
        old = dict(records=[dict(rec,at=T)])
        claims = [dict(rec,ip='192.0.2.5',source='ARP')]
        station = dict(associated=True,mac=CLIENT,ip='192.0.2.5',vlan=15,seenAt=T1)
        wifi = dict(controllers=[dict(id='AC',seenAt=T1,stations=[station])])
        def observed(scope):
            return watch.correlate([dict(rec)],old,claims,wifi,NOW,{'AC':scope})[0]
        self.assertTrue(observed('other')['stable'])
        self.assertFalse(observed('campus')['stable'])
        station['mac'] = OTHER
        self.assertFalse(observed('campus')['claims'][0]['verified'])
        station['vlan'] = 16
        self.assertTrue(observed('campus')['claims'][0]['verified'])
        station.update(mac=CLIENT,seenAt=OLD)
        self.assertTrue(observed('campus')['stable'])

    def test_aggregate_member_never_becomes_an_endpoint_and_missing_membership_is_explicit(self):
        import access_watch as w
        target = dict(model='E',ip='192.0.2.4',n='SW',scope='campus')
        port = dict(type=6,index='1',name='GE1',oper=1,seriesKey='P')
        lag = dict(status='complete',rows=[dict(index='1',values=dict(dot3adAggPortAttachedAggID=99))])
        d = dict(id=w.managed_id(target),seriesKey='D',interfaces={'rows':[port]},
                 tables={'dot3adAggPortEntry':lag})
        idx = (4,2,0,0,0,0,1)
        class Reader:
            def column(self,oid,*_):
                return {w.Q_PORT:{idx:5},w.BR_PORT_IF:{(5,):1},w.VLAN_FDB:{(0,15):4}}[oid],'complete'
        def exact(_,oid,*args,**kw):
            return ({idx:3} if oid==w.Q_STATUS else {(1,):b'GE1'}),True
        denied = w.exclusions({},{'edges':[dict(a=d['id'],aPort='Bridge-Aggregation99',b='core',bPort='XGE99')]})
        with patch.object(w,'query_instances',side_effect=exact):
            self.assertFalse(w.read_switch(Reader(),target,d,denied)[0])
            lag.update(status='partial',rows=[])
            rows,_,reason = w.read_switch(Reader(),target,d,denied)
            self.assertTrue(reason)
            self.assertTrue(rows[0]['aggregationUnknown'])
            entry, = w.correlate([dict(rows[0],at=T1)],dict(records=[dict(rows[0],at=T)]),[],{},NOW)
            self.assertFalse(entry['stable'])
