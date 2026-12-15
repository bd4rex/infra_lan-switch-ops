"""Synthetic receipts and transition replay. No polling or local service dependencies."""
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'relations'))
import quality as q
import quality_view as view
import quality_import as backfill
import trends


class Quality(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        q.init(self.db)
        self.now=int(time.time())

    def feed(self, db=None):
        return view.summary(db or self.db,None,{},{},{},self.now,24)

    def test_transition_requires_credible_pair(self):
        before=dict(oper=1,admin=1,stamp=self.now-30,uptime=300)
        after=dict(oper=2,admin=1,stamp=self.now,uptime=330)
        def event(a,b):
            return q.transition('fast','i','switch','device','p','GE1',a,b)
        self.assertEqual(event(before,after)[7],'down')
        for a,b in [(None,after),(before,dict(after,admin=2)),(before,dict(after,uptime=29)),
                (before,dict(after,oper=None)),(dict(before,stamp=self.now-120),after),
                (dict(before,oper=2),after),(dict(before,admin=2),after)]:
            self.assertIsNone(event(a,b))

    def test_repeated_down_is_not_multiple_failures(self):
        at=self.now-150
        events=[]
        for n,(a,b) in enumerate(zip([1,2,2,1],[2,2,1,2])):
            events.append(q.transition('fast','s','SW','d','p','1',dict(stamp=at+30*n,oper=a),
                         dict(stamp=at+30*(n+1),oper=b),legacy=True))
        q.store(self.db,'fast',self.now,1,1,1,events=events)
        row,=self.feed()['links']
        self.assertEqual((row['down'],row['up'],row['frequent'],row['state']),(2,1,True,'unknown'))
        self.assertTrue(all(e['legacy'] for e in row['events']))

    def test_quality_is_distinct_from_speed(self):
        q.store(self.db,'fast',self.now-90,4,4,1,valid=2,down=1,warm=1)
        q.store(self.db,'fast',self.now-30,4,3,1,[q.receipt('a','A','partial',800,'read timeout',1)])
        q.store(self.db,'fast',self.now,0,0,0,skipped=True,reason='baseline')
        resp=self.feed()
        row=resp['sources'][0]
        self.assertEqual([row[k]for k in ('runs','good','partial','missing','skipped','rate')],[3,1,1,1,1,25.0])
        self.assertEqual(resp['devices'][0]['reason'],'read timeout')

    def test_balanced_timer_has_no_artificial_gap(self):
        at=self.now-90
        for t in (at,at+22,at+67,at+90):
            q.store(self.db,'fast',t,3,3,0.2)
        self.assertEqual(self.feed()['sources'][0]['rate'],100)

    def test_historical_summary_and_state_replay_are_idempotent(self):
        at=self.now-90
        src=backfill.parse('fast','core/aggregation devices=1 expected=1 read=1 valid=0 elapsed=0.8 retries=0',at)
        self.assertIsNone(backfill.parse('fast','arbitrary job text',at))
        for _ in range(2):backfill.summaries(self.db,'fast',[src],at-5,self.now)
        self.assertEqual(self.db.execute('select count(*) from qc_runs').fetchone()[0],1)
        data=[('uplink','d','p',at+sec,[None,None,state,1000,30])for sec,state in [(0,1),(30,2),(60,2),(90,1)]]
        trends.record(self.db,data,now=self.now)
        dev=dict(name='SW',role='汇聚交换机',id='a',seriesKey='d',interfaces={'rows':[dict(seriesKey='p',name='1')]})
        events=backfill.recover_links(self.db,[dev],at,self.now)
        self.assertEqual([e[7]for e in events],['down','up'])

    def test_metrics_collects_partial_details_and_reasons(self):
        d=dict(id='d',name='SW',status='partial',tables={'optical':{'status':'unavailable'}},
               interfaces={'status':'complete'},elapsedMs=12)
        with tempfile.TemporaryDirectory() as td:
            root=Path(td)
            q.metric_run(root,[d],{},0.45,dict(read=3,accepted=2,skipped=1,reasons={'x':1}))
            db=sqlite3.connect(root/'metrics.sqlite3')
            try:
                out=view.summary(db,None,{},{},{},int(time.time()),2)
                self.assertEqual(out['position']['skipped'],1)
                self.assertEqual(out['issues'][0]['reason'],'optical')
                self.assertEqual(out['devices'][0]['maxMs'],12)
            finally:db.close()

    def test_fast_log_contains_reason_bounds(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td)
            q.fast_run(root,{}, {}, {},{'d':dict(expected=12,attempted=5,errors=['batch 1'],elapsedMs=105,retries=1)},[('d','S')],1.2,False)
            db=sqlite3.connect(root/'metrics.sqlite3')
            try:
                report=view.summary(db,None,{},{},{},int(time.time()),2)
                issue=report['issues'][0]
                self.assertEqual((issue['failed'],issue['skipped'],issue['retries']),(5,7,1))
            finally: db.close()

    def test_missing_fast_device_does_not_make_run_successful(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td)
            q.fast_run(root,{}, {}, {},{},[('a','A')],0.01,False)
            db=sqlite3.connect(root/'metrics.sqlite3')
            try:
                self.assertEqual(db.execute('select disposition from qc_runs').fetchone()[0],'partial')
            finally:db.close()

    def test_baseline_sync_and_published_index_do_not_double_count(self):
        with tempfile.TemporaryDirectory() as td:
            from datetime import datetime
            root=Path(td)
            src=sqlite3.connect(root/'ops.db')
            at=datetime.fromtimestamp(self.now-600).astimezone().isoformat(timespec='seconds')
            src.execute('CREATE TABLE snapshots(id,ts,total,online,elapsed)')
            src.execute('CREATE TABLE metrics(snap_id,device_id,n,alive)')
            src.execute("INSERT INTO metrics VALUES (1,'D','SW',0)")
            src.execute('INSERT INTO snapshots VALUES (1,?,1,0,1)',(at,))
            src.commit()
            src.close()
            for _ in range(2):
                q.baseline_runs(root,root/'ops.db',self.now)
            db=sqlite3.connect(root/'metrics.sqlite3')
            try:
                end=datetime.fromtimestamp(self.now).astimezone().isoformat(timespec='seconds')
                index={'snapshots':[dict(ts=at,total=1,online=0),dict(ts=end,total=1,online=1)]}
                out=view.summary(db,index,{},{},{},self.now,2)
                source=next(r for r in out['sources'] if r['key']=='baseline')
                self.assertEqual((source['runs'],source['good'],source['partial']),(2,1,1))
                self.assertEqual(out['devices'][0]['bad'],1)
            finally:db.close()

    def test_timer_whole_hour_no_collision_or_skipped_slots(self):
        unit=(ROOT/'systemd/ops-fast-links@.timer').read_text(encoding='utf-8')
        slots=[]
        for line in unit.splitlines():
            if not line.startswith('OnCalendar='):
                continue
            _,minutes,seconds=line.split(':')
            for part in minutes.split(','):
                ends=[int(s) for s in part.split('..')]
                for minute in range(ends[0],ends[-1]+1):
                    slots.extend(minute*60+int(s) for s in seconds.split(','))
        slots.sort()
        self.assertEqual(len(set(slots)),120)
        self.assertNotIn(7*60+54,slots)
        self.assertFalse(any(7*60+40<=s<=8*60+20 for s in slots))
        self.assertEqual(len(slots),120)
        delays=[b-a for a,b in zip(slots,slots[1:]+[slots[0]+3600])]
        self.assertGreaterEqual(min(delays),18)
        self.assertLessEqual(max(delays),56)
        self.assertEqual(sum(delays),3600)

    def test_link_state_survives_recovery_and_stale_peer_not_invented(self):
        at=self.now-210
        def row(offset,oper):
            return dict(oper=oper,admin=1,stamp=at+offset,uptime=at+offset-10)
        events=[q.transition("fast","a","switch","d","p","1",row(t,op1),row(t+30,op2))
                for t,op1,op2 in [(0,1,2),(30,2,1),(90,1,2),(120,2,1)]]
        q.store(self.db,'fast',self.now,1,1,1,events=events)
        fast=dict(devices=[dict(seriesKey="d",ports=[dict(at=self.now,oper=1,key="p",admin=1)])])
        link,=view.summary(self.db,None,{},fast,{},self.now,24)['links']
        self.assertEqual((link['state'],link['down'],link['up'],link['frequent']),('up',2,2,True))
        self.assertTrue(all(not e['legacy'] for e in link['events']))
        stale,=view.summary(self.db,None,{},fast,{},self.now+90,24)['links']
        self.assertEqual(stale['state'],'unknown')

    def test_no_cross_identity_and_skip_when_not_observed(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            d=dict(name="access",role="接入交换机",id="i",seriesKey="replaced",status="complete",seenAt=self.now,
                   uptime=1000,interfaces=dict(rows=[dict(name="p",seriesKey="P",oper=2,admin=1,type=117)]))
            prev=dict(d,seriesKey="original",seenAt=self.now-600,uptime=400,
                      interfaces=dict(rows=[dict(name="p",seriesKey="P",oper=1,admin=1,type=117)]))
            q.metric_run(root,[d],{"i":prev},2,dict(accepted=0))
            q.skipped(root,'access','测试让行')
            db=sqlite3.connect(root/'metrics.sqlite3')
            try:
                stats=view.summary(db,None,{},{},{},int(time.time()),24)
                self.assertEqual(stats['links'],[])
                self.assertEqual(next(v for v in stats['sources'] if v['key']=='access')['skipped'],1)
            finally:db.close()

    @unittest.skipUnless(sys.platform.startswith('linux'),'requires Linux collector')
    def test_one_missing_poll_preserves_only_verified_counter_anchor(self):
        import fast_links as f
        p=dict(seriesKey='p',name='P',index='1',admin=1)
        last=dict(p=f.derive(p,[100,200,0,1,b'P',1000],500,10,None))
        last['p']['admin']=1
        jobs=[('192.0.2.1','D','d',[p])]
        current={'d':{}}
        cached=f.saved_counters(current,{'d':last},jobs)
        self.assertEqual(current['d'],{})
        anchor=cached['d']['p']
        self.assertTrue(anchor['missed'])
        self.assertEqual(f.saved_counters(current,cached,jobs),{'d':{}})
        ok=f.derive(p,[850,1700,0,1,b'P',1000],560,70,anchor)
        self.assertEqual((ok['recovered'],ok['rxBps'],ok['txBps'],ok['intervalSeconds']),(True,100,200,60))
        for state in [dict(anchor,admin=2),dict(anchor,key='other'),dict(anchor,discontinuity=3),dict(anchor,uptime=60)]:
            v=f.derive(p,[850,1700,0,1,b'P',1000],560,70,state)
            self.assertEqual((v['recovered'],v['rxBps']),(False,None))
        rollback=f.derive(p,[1,1700,0,1,b'P',1000],560,70,anchor)
        self.assertEqual((rollback['recovered'],rollback['rxBps'],rollback['txBps']),(False,None,None))
        self.assertIsNone(q.transition('fast','dev','S','dev','p','P',anchor,dict(ok,admin=1,oper=2)))

    @unittest.skipUnless(sys.platform.startswith('linux'),'requires Linux collector')
    def test_real_timer_window_preserves_measurement_and_rejects_ordinary_gap(self):
        import fast_links as f
        p=dict(seriesKey="p",index="1",name="GE1",admin=1)
        t=self.now//3600*3600+450
        before=f.derive(p,[100,110,0,1,b'GE1',1000],400,t,None)
        after=f.derive(p,[800,810,0,1,b'GE1',1000],456,t+56,before)
        self.assertEqual((after['intervalSeconds'],after['rxBps'],after['recovered']),(56,100,False))
        self.assertIsNone(f.derive(p,[800,810,0,1,b'GE1',1000],456,t+956,dict(before,stamp=t+900))['rxBps'])
        self.assertIsNone(f.derive(p,[800,810,1,1,b'GE1',1000],456,t+56,before)['rxBps'])
        times=[t-36,t-18,t,t+56,t+84]
        runs=[dict(at=i+3,disposition='ok') for i in times]
        self.assertEqual(view.source_summary('fast',runs,t-3600,t+90)['missing'],0)
        self.assertFalse(q.scheduled_span(t-30,t+56))
        self.assertFalse(q.scheduled_span(t,t+86))
