"""Regression tests against synthetic counters, local files and transient SQLite databases."""
import importlib.util
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT/key) for key in ('relations','providers','ui_server')]
if not sys.platform.startswith("linux"):
    raise unittest.SkipTest("collector requires flock")
import collect_metrics as metrics
import campaign_publish
import campaign_receipt
import topology_api
from wireless_model import normalize_wireless


def module(name):
    spec=importlib.util.spec_from_file_location("ops_"+name,ROOT/"collector"/(name+".py"))
    item=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(item)
    return item


base=module('inspect')
repair=module('repair_history')
backup=module('backup')
A="2026-12-12T11:00:00+08:00"
B="2026-12-12T11:10:00+08:00"
dev=dict(n='fixture',on=1,up_s=5000,ports=2,port_up=2,err_in=13,err_out=2,top=[],id="a",portSet="set1")


class Baseline(unittest.TestCase):
    def test_reset_recovery_and_gaps(self):
        now=dict(dev,up_s=5600,err_in=50000)
        self.assertEqual(base.observations(dict(dev,on=0),now)[0][0],'恢复应答')
        self.assertEqual([e[0] for e in base.observations(dev,dict(now,up_s=20))],['重启'])
        self.assertEqual([e[0] for e in base.observations(dev,dict(now,err_out=0))],['计数回落'])
        for prior in (dict(dev,portSet="replacement"),dict(dev,err_out=None),dict(dev,id="b")):
            self.assertFalse(base.observations(prior,now))
        self.assertFalse(base.adjacent(A,'2026-12-12T11:20:00+08:00'))
        self.assertEqual(base.observations(dev,now)[0][0],'新增错误')

    def test_partial_column_never_becomes_zero(self):
        def read(ip,oid):
            if oid.endswith('.2'):return [(oid+'.1','Port1')],True
            return [],False
        with patch.object(base,'get',return_value=200),patch.object(base,'read_column',side_effect=read):
            v=base.poll({'n':'demo','ip':'192.0.2.1'})
        self.assertEqual(v['quality'],'partial')
        self.assertIsNone(v['port_up'])
        self.assertIsNone(v['err_in'])

    def test_logical_register_tunnel_does_not_mask_physical_errors(self):
        def read(ip,oid):
            values={'2':['GigabitEthernet1/1','Register-Tunnel0'],'7':[1,1],'8':[1,1],'14':[27],'20':[1]}
            return [(oid+'.'+str(i+1),v) for i,v in enumerate(values[oid.split('.')[-1]])],True
        with patch.object(base,'get',return_value=120),patch.object(base,'read_column',side_effect=read):
            row=base.poll(dict(n='demo',ip='192.0.2.10'))
        self.assertEqual((row['ports'],row['err_in'],row['err_out'],row['quality']),(1,27,1,'complete'))

    def test_backfill_repeat_and_duplicate_repair(self):
        with tempfile.TemporaryDirectory() as z:
            root=Path(z)
            rel='history/20261212/snap-110000.json'
            data=dict(counts=dict(total=1,online=1,offline=0,**{k:dev[k] for k in ('ports','port_up','err_in','err_out')}),devices=[dev],ts=A)
            (root/rel).parent.mkdir(parents=True)
            (root/rel).write_text(json.dumps(data))
            with patch.multiple(base,DATA=z,HIST=str(root/'history'),DB=str(root/'ops.db')):
                db=base.db_open()
                self.assertEqual(base.backfill(db),1)
                self.assertEqual(base.db_insert_snapshot(db,data,rel),(1,False))
                db.execute('DROP INDEX one_metric')
                db.execute('INSERT INTO metrics SELECT * FROM metrics')
                db.execute('UPDATE metrics SET err_in=9 WHERE rowid=1')
                db.commit()
                with db:self.assertEqual(repair.repair(db,root)['archived'],1)
                with db:self.assertEqual(repair.repair(db,root)['archived'],0)
                self.assertEqual(db.execute('select err_in from metrics').fetchone()[0],13)
                db.close()

class Metrics(unittest.TestCase):
    def test_health_signals_and_uninstalled(self):
        fields={k:v for g in json.loads((ROOT/'relations/metric-profiles.json').read_text())['groups'] for k,v in g['fields'].items()}
        def check(k,n):
            return metrics.health_alerts({'tables':{'x':{'fields':fields,'rows':[{'values':{k:n},'index':'1'}]}}})
        name='hh3cEntityExtErrorStatus'
        self.assertEqual(check(name,41)[0]['value'],'fanError')
        self.assertFalse(check(name,4))
        self.assertIn('999',check(name,999)[0]['value'])
        self.assertFalse(check('sysExtPowerSupplyStatus',1))
        self.assertIn('冗余',check('sysExtPowerSupplyStatus',2)[0]['value'])

    def test_h3c_counter_width_and_ap_reboot(self):
        def sample(at,amount,uptime=4000,wide=True):
            def table(name,v,index='1.65.1'):
                return dict(status='complete',at=at,fields={name:{}},rows=[dict(index=index,values={name:v})])
            tables={'hh3cDot11APRadioEntry':table('hh3cDot11Channel',1),
                    'hh3cDot11APObjectStatusEntry':table('hh3cDot11APOperationStatus',5,'1.65'),
                    'hh3cDot11APSysInfoByAPIDEntry':table('hh3cDot11APSysUpTime2',uptime,'1.65'),
                    'hh3cDot11APRxStatisEntry':table('hh3cDot11RxFrameBytes',amount%(2**32))}
            if wide:
                tables['hh3cDot11RadioRxStatis64Entry']=table('hh3cDot11Rx64FrameBytes',amount)
            return dict(kind="h3c-ac",name="demo",tables=tables,seenAt=at,uptime=5000)
        old=normalize_wireless(sample(A,2**60))
        for amount in (1000,7500000000,2**35+1):
            d=normalize_wireless(sample(B,2**60+amount,4600),old)
            self.assertEqual(d['aps'][0]['rxBps'],round(amount*8/600,2))
        for bad in (sample(B,2**60+1,2),sample(B,2**60+7500000000,4600,False),sample(B,1)):
            self.assertIsNone(normalize_wireless(bad,old)['aps'][0]['rxBps'])

    def test_identity_and_trial_isolation(self):
        with tempfile.TemporaryDirectory() as tmp:
            out=Path(tmp)/"data"
            out.mkdir()
            real=out/'wireless.json'
            real.write_text('fixture')
            cfg=Path(tmp)/'config.json'
            cfg.write_text(json.dumps({'output':str(out/'relations/other-devices.json')}))
            with self.assertRaises(ValueError):metrics.run(cfg,'demo')
            with self.assertRaises(ValueError):metrics.run(cfg,'demo',out,Path(tmp)/'state')
            self.assertEqual(real.read_text(),'fixture')
        old=dict(id='old',model='test')
        a=dict(name='Port1',index='7',rxBps=23)
        d=dict(id='new',model='test',interfaces=dict(rows=[a]))
        metrics.prepare_identity(d,old)
        self.assertIsNone(a['rxBps'])
        b=dict(a,index='6')
        d['interfaces']['rows']=[b]
        metrics.prepare_identity(d,d)
        self.assertNotEqual(a['seriesKey'],b['seriesKey'])

    def test_history_key_separates_legacy_data_and_expiry_index(self):
        import time
        with tempfile.TemporaryDirectory() as folder:
            device=dict(id="a",seriesKey="d-1",name="test",seenAt=metrics.now(),
              interfaces=dict(rows=[dict(seriesKey="p-3",name="x",oper=1,rxBps=123)]))
            metrics.history(Path(folder),[device],[])
            db=sqlite3.connect(Path(folder)/"metrics.sqlite3")
            db.execute("INSERT INTO ports(device,port,at,rx) VALUES('test','x',?,999)",(int(time.time()),))
            result=topology_api.query_series(db,'port','d-1','p-3',24)
            self.assertEqual([p['rx'] for p in result['points']],[123])
            self.assertEqual(result['legacyPoints'][0]['rx'],999)
            self.assertIn('ports_expiry',db.execute('EXPLAIN QUERY PLAN SELECT rowid FROM ports WHERE at<1').fetchone()[-1])
            db.close()


class Campaign(unittest.TestCase):
    def test_failed_final_export_is_not_a_success(self):
        with patch.object(campaign_publish.subprocess,'run',return_value=SimpleNamespace(returncode=75)) as runner,patch.object(campaign_publish.time,'sleep'):
            with self.assertRaises(RuntimeError):campaign_publish.export_batch("case",["a"],True)
            self.assertEqual(runner.call_count,3)

    def test_archive_requires_exact_set_timestamps_and_digest(self):
        with tempfile.TemporaryDirectory() as root:
            path=Path(root)
            srcs=('netdisco','librenms')
            progress=dict(id='case',targetKeys=['a'],state='complete',completed=1,
              devices={'a':dict(nativeId='k',sources={k:dict(status='ok',finishedAt=A) for k in srcs})})
            device=dict(key='a',nativeId='k',sources={k:dict(pollAt=A,pollStatus='ok') for k in srcs})
            summary=dict(generatedAt=B,devices=[device])
            campaign_receipt.freeze(path,progress,summary,dict(records=[]),{})
            device['key']='b'
            with self.assertRaises(ValueError):campaign_receipt.verify_window(progress,summary)
            device['key']='a'
            device['sources']['netdisco']['pollAt']=B
            with self.assertRaises(ValueError):campaign_receipt.verify_window(progress,summary)
            self.assertEqual(campaign_receipt.sealed(path,progress)[0]['devices'][0]['sources']['netdisco']['pollAt'],A)
            (path/'sealed-export.json').write_text(json.dumps(dict(campaign='case')))
            with self.assertRaises(ValueError):campaign_receipt.sealed(path,progress)
