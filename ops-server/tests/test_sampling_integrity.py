"""Synthetic counter, table and sampling-window regressions. No live reads."""
from contextlib import closing
import importlib.util
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
if not sys.platform.startswith('linux'):
    raise unittest.SkipTest('collectors require flock')
sys.path.insert(0, str(ROOT / 'relations'))
import collect_metrics as metrics
import fast_links
import power
from metric_reader import MetricReader
from snmp_read import AgentError, ReadError
from wireless_model import normalize_wireless

spec = importlib.util.spec_from_file_location('baseline', ROOT / 'collector' / 'inspect.py')
base = importlib.util.module_from_spec(spec)
with patch.dict('os.environ', SNMP_COMMUNITY='synthetic'):
    spec.loader.exec_module(base)

A = '2026-12-12T11:00:00+08:00'
B = '2026-12-12T11:10:00+08:00'


class Uptime(unittest.TestCase):
    def test_baseline_migrates_and_compares_actual_uptime_samples(self):
        first = dict(n='sw', id='x', on=1, ports=1, port_up=1, portSet='p',
                     up_s=40, uptimeAt=A, err_in=13, err_out=0)
        second = dict(first, up_s=200, uptimeAt=B, err_in=25)
        with tempfile.TemporaryDirectory() as folder, patch.object(base, 'DB', folder+'/ops.db'):
            with closing(sqlite3.connect(base.DB)) as old:
                old.executescript(base.SCHEMA)
                old.execute("INSERT INTO metrics (snap_id,n,err_in) VALUES (0,'legacy',3)")
                old.commit()
            with closing(base.db_open()) as db:
                self.assertEqual(db.execute('SELECT err_in,uptime_at FROM metrics').fetchone(), (3,None))
                for i, (ts, row) in enumerate(((A,first),(B,second))):
                    counts = dict(total=1, online=1, offline=0, ports=1, port_up=1,
                                  err_in=row['err_in'], err_out=0)
                    sid,_ = base.db_insert_snapshot(db, dict(ts=ts, counts=counts, devices=[row]),
                                                    f'history/20261212/{i}.json')
                prev,ts = base.db_prev_metrics(db,sid)
                self.assertEqual(prev['sw']['uptimeAt'], A)
                events = base.db_events(db,sid,B,[second],prev,ts)
                self.assertEqual([e[3] for e in events], ['重启'])
        self.assertEqual(base.observations(first,dict(second,uptimeAt=None),600)[0][0], '重启')
        self.assertEqual(base.observations(first,dict(second,up_s=637),690)[0][0], '新增错误')

    def test_interface_and_poe_share_reboot_boundary(self):
        def device(at, up, count, state):
            port = dict(type=6, name='2', index='8', seriesKey='p', oper=1,
                        inOctets=count*1000, inErrors=count, discontinuity=0)
            values = dict(pethPsePortPowerDeniedCounter=count, pethPsePortDetectionStatus=state)
            return dict(seriesKey='d', model='2930F', seenAt=at, uptime=up, uptimeAt=at,
                        interfaces={'rows':[port]},
                        tables={'pethPsePortEntry':dict(rows=[dict(index='1.2',values=values)])})
        old = device(A,40,13,3)
        power.normalize(old,{})
        for up,delta in [(200,None),(635,12)]:
            new = device(B,up,25,2)
            power.normalize(new,old)
            port = new['power']['ports'][0]
            self.assertEqual(port['denied'],delta)
            self.assertEqual(port['lost'],delta is not None)
            reader = Mock()
            row = new['interfaces']['rows'][0]
            reader.columns.return_value = ({k:{(8,):v} for k,v in row.items() if k in metrics.PORT_FIELDS}, {})
            with patch.object(metrics,'now',return_value=B):
                current = metrics.interfaces(reader,old,up,B)[0]['rows'][0]
            self.assertEqual(current['deltaInErrors'],delta)
            self.assertEqual(current['rxBps'],None if delta is None else 160)

    def test_ap_and_controller_uptime_are_checked_independently(self):
        def device(at,ac_up,ap_up,octets):
            def table(index,**fields):
                return dict(at=at,status='complete',fields={k:{} for k in fields},
                            rows=[dict(index=index,values=fields)])
            tables = {
                'hh3cDot11APObjectStatusEntry':table('1.65',hh3cDot11APOperationStatus=5),
                'hh3cDot11APSysInfoByAPIDEntry':table('1.65',hh3cDot11APSysUpTime2=ap_up),
                'hh3cDot11APRadioEntry':table('1.65.1',hh3cDot11Channel=1),
                'hh3cDot11RadioRxStatis64Entry':table('1.65.1',hh3cDot11Rx64FrameBytes=octets),
            }
            return dict(kind='h3c-ac',name='AC',tables=tables,seenAt=at,uptime=ac_up,uptimeAt=at)
        old = normalize_wireless(device(A,40,40,1000))
        for ac,ap,rx in [(640,640,80),(200,640,None),(640,200,None)]:
            new = normalize_wireless(device(B,ac,ap,7000),old)
            self.assertEqual(new['aps'][0]['rxBps'],rx)


class TableQuality(unittest.TestCase):
    def test_restarted_column_does_not_merge_removed_rows(self):
        root = (1,3,6,1,4)
        timeout = ReadError('timeout')
        reader = MetricReader('192.0.2.1','synthetic')
        end = ((1,3,6,1,5),0)
        for retry,expected,quality in [
            ([[(root+(2,),22),end]],{(2,):22},'complete'),
            ([[end]],{},'empty-or-unsupported'),
            ([timeout,timeout],{(1,):11},'partial'),
        ]:
            with patch.object(reader,'request',side_effect=[[(root+(1,),11)],timeout,timeout,*retry]):
                data,flags = reader.columns({'clients':{'oid':root}})
            self.assertEqual((data['clients'],flags['clients']), (expected,quality))

    def test_poe_group_without_budget_keeps_faulty_port(self):
        d = dict(seriesKey='d',model='other',seenAt=A,uptime=100,interfaces={'rows':[]},
                 tables={'pethMainPseEntry':dict(rows=[dict(index='1',values={'pethMainPsePower':100})]),
                         'pethPsePortEntry':dict(rows=[dict(index='2.1',values={'pethPsePortDetectionStatus':4})])})
        power.normalize(d,{})
        self.assertEqual([(g['id'],g['capacity']) for g in d['power']['groups']], [('1',100),('2',None)])
        self.assertEqual(d['power']['ports'][0]['state'],4)

    def test_incomplete_radio_load_never_becomes_an_ap_total(self):
        ap = '1.2.3.4.5.6'
        tables = {
            'wlsxWlanAPEntry':dict(status='complete',fields={},rows=[dict(index=ap,values={})]),
            'wlsxWlanRadioEntry':dict(rows=[dict(index=ap+'.1',values={'wlanAPRadioNumAssociatedClients':4})]),
        }
        device = dict(kind='aruba-ac',name='AC',tables=tables,seenAt=A)
        for status,count in [('partial',None),('limited',None),('complete',4)]:
            tables['wlsxWlanRadioEntry']['status'] = status
            result = normalize_wireless(device)
            self.assertEqual(result['aps'][0]['clients'],count)
            self.assertEqual(result['radios'][0]['clients'],4)


class FastPolling(unittest.TestCase):
    def test_skip_failed_batch_once_and_keep_original_deadline(self):
        ports = [dict(name='p',index=str(i),seriesKey=str(i)) for i in range(11)]
        target = ('192.0.2.1','id','dev',ports)
        timeout = ReadError('no validated response')
        reply = [(None,v) for v in [2000,20,20,0,1,b'p',1000]]
        for errors,retries in [([AgentError(1,0)],0),([timeout,timeout],1)]:
            replies = iter([*errors,reply+reply[1:]*4,reply])
            seen = []
            def request(reader,oids):
                seen.append((reader.timeout,reader.deadline))
                v = next(replies)
                if isinstance(v,Exception):
                    raise v
                return v
            with patch.object(fast_links.Reader,'request',request), patch.object(fast_links.time,'monotonic',return_value=10):
                _,_,rows,count,used = fast_links.read_device(target,'synthetic',{},18)
            self.assertEqual((set(rows),count,used),({str(i) for i in range(5,11)},11,retries))
            self.assertEqual(seen,[(.9,16)]+[(1.25,16)]*retries+[(.9,16)]*2)
        with patch.object(fast_links.Reader,'request',side_effect=timeout) as get, patch.object(
                fast_links.time,'monotonic',side_effect=[10,10,10,11]):
            result = fast_links.read_device(target,'synthetic',{},11)
        self.assertEqual((get.call_count,result[4]),(1,0))
