"""Synthetic restore sets and time-window regressions. No live collection."""
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'relations'))
sys.path.insert(0, str(ROOT/'ui_server'))
import trends
import topology_api


def collector(name):
    spec = importlib.util.spec_from_file_location('ops_'+name,ROOT/'collector'/(name+'.py'))
    module = importlib.util.module_from_spec(spec)
    if os.name == 'nt':
        # The production lock is POSIX-only. Keep SQLite, tar and filesystem I/O real.
        lock = SimpleNamespace(LOCK_EX=2,LOCK_NB=4,flock=lambda *_: None)
        with patch.dict(sys.modules,fcntl=lock):
            spec.loader.exec_module(module)
    else:
        spec.loader.exec_module(module)
    return module


backup = collector('backup')
repair = collector('repair_history')

DAY = trends.DAY
AT = 1797091200 // DAY * DAY + 3600


def power(at,watts):
    return ('power','device','port',at,[watts,3,1,0,0,1])


class TrendRetention(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)

    def test_resume_after_detail_expires_without_daily_rollup(self):
        trends.record(self.db,[power(AT,20)],AT)
        resume = AT+92*DAY
        trends.record(self.db,[power(resume,5)],resume)
        points = trends.query(self.db,'power','device','port',110*24,True,resume)
        self.assertEqual([(p['at'],p['watts']) for p in points],[(AT,20),(resume,5)])
        self.assertEqual(self.db.execute('SELECT count(*) FROM detail_blocks').fetchone()[0],1)
        self.assertEqual(self.db.execute('SELECT count(*) FROM hour_blocks').fetchone()[0],1)
        # Empty days after an outage must not keep the daily rollup behind.
        trends.record(self.db,[],resume+DAY)
        self.assertEqual(self.db.execute('SELECT count(*) FROM hour_blocks').fetchone()[0],2)
        trends.record(self.db,[],resume+450*DAY)
        self.assertEqual(self.db.execute('SELECT count(*) FROM hour_blocks').fetchone()[0],0)

    def test_previous_day_stays_open_for_late_arrivals(self):
        midnight = AT-3600
        trends.record(self.db,[power(midnight-300,3)],midnight-300)
        trends.record(self.db,[power(midnight-100,7)],midnight+1200)
        self.assertEqual(self.db.execute('SELECT count(*) FROM hour_blocks').fetchone()[0],0)
        trends.record(self.db,[],midnight+1800)
        p, = trends.query(self.db,'power','device','port',24,True,midnight+1800)
        self.assertEqual((p['watts'],p['samples']),(5,2))

    def test_past_uplink_window_reads_only_overlapping_blocks(self):
        for start in range(AT-2400,AT+7200,1200):
            samples = [('uplink','d','p',at,[1,2,1,1000,30]) for at in range(start,start+1200,30)]
            trends.record(self.db,samples,start+1200)
        trends.record(self.db,[('uplink','d','p',AT+89*DAY,[1,2,1,1000,30])],AT+89*DAY)
        with patch.object(trends,'unpack',wraps=trends.unpack) as unpack:
            points = trends.query(self.db,'uplink','d','p',1,False,AT+3630)
        self.assertEqual(unpack.call_count,4)
        self.assertEqual([p['at'] for p in points],list(range(AT+30,AT+3631,30)))

    def test_past_hourly_query_omits_later_blocks(self):
        for at in (AT,AT+3600,AT+DAY,AT+2*DAY):
            trends.record(self.db,[power(at,8)],at)
        with patch.object(trends,'unpack',wraps=trends.unpack) as unpack:
            points = trends.query(self.db,'power','device','port',24,True,AT+3599)
        self.assertEqual([p['at'] for p in points],[AT])
        self.assertEqual(unpack.call_count,1)

    def test_cutoff_inside_finalized_hour_uses_only_earlier_samples(self):
        trends.record(self.db,[power(AT,8),power(AT+600,20)],AT+600)
        trends.record(self.db,[],AT+DAY)
        p, = trends.query(self.db,'power','device','port',24,True,AT+300)
        self.assertEqual((p['watts'],p['samples'],p['denied']),(8,1,1))

    def test_partial_first_and_last_hours_preserve_exact_samples_and_events(self):
        start = AT + 1800
        end = start + 169*3600
        for at,watts in [(start-1,95),(start+600,40),(start+1200,40),
                         (start+3600,12),(end,32),(end+1,109)]:
            trends.record(self.db,[power(at,watts)],at)
        for rolled in (False,True):
            if rolled:
                trends.record(self.db,[],end+DAY)
            points=trends.query(self.db,'power','device','port',169,True,end)
            self.assertEqual([(p['at'],p['wattsMax'],p['denied']) for p in points],
                             [(start,40,2),(AT+3600,12,1),(end-1800,32,1)])
            self.assertEqual([p.get('partialHour',False) for p in points],[True,False,True])

    def test_expired_partial_hour_is_reported_instead_of_using_full_total(self):
        trends.record(self.db,[power(AT,12),power(AT+600,30)],AT+600)
        trends.record(self.db,[],AT+92*DAY)
        gaps=[]
        points=trends.query(self.db,'power','device','port',92*24,True,AT+92*DAY+300,gaps=gaps)
        self.assertEqual(points,[])
        self.assertEqual(gaps,[dict(start=AT+300,end=AT+3599,reason='partial-hour-detail-unavailable')])

    def test_historical_api_end_never_moves_forward_at_retention_boundary(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'metrics.sqlite3'
            end = AT - 89*DAY
            with closing(sqlite3.connect(path)) as db,db:
                for at in (end-DAY-1,end-DAY,end-1,end+600,end+3*DAY):
                    trends.record(db,[power(at,40)],at)
            def request(cutoff,hours):
                params=dict(kind=['power'],device=['device'],port=['port'],
                            hours=[str(hours)],end=[str(cutoff)])
                return topology_api.trend(params)
            with patch.object(topology_api,'METRICS_DB',path),patch.object(topology_api.time,'time',return_value=AT):
                result=request(end,168)
                self.assertEqual((result['end'],result['start'],result['clipped']),(end,AT-90*DAY,True))
                self.assertEqual([p['at']-end for p in result['points']],[-DAY,-1])
                self.assertEqual(request(end-DAY-1,168)['points'],[])
                hourly=request(end,169)
                self.assertEqual(hourly['end'],end)
                self.assertEqual(sum(p['denied'] for p in hourly['points']),3)


class RestoreSets(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.data = self.base/'data'
        self.state = self.base/'relations/metrics-state'
        self.state.mkdir(parents=True)
        for rel in ('relations/site/topology-edit.key','relations/site/.snmp-community',
                    'collector/targets.json','relations/site.json','data/wireless.json',
                    'data/telemetry.json','current/dashboard.html','topology/current.json'):
            path = self.base/rel
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text(json.dumps({'nodes':[1],'version':7}),encoding='utf-8')
        with closing(sqlite3.connect(self.data/'ops.db')) as con:
            con.executescript('CREATE TABLE snapshots(id INTEGER PRIMARY KEY,p,ts);'
                              'CREATE TABLE metrics(x); CREATE TABLE events(x);')
        with closing(sqlite3.connect(self.state/'metrics.sqlite3')) as con:
            con.executescript('CREATE TABLE ports(x); CREATE TABLE aps(x);')
        self.snapshot(0)

    def snapshot(self, minute, publish=True):
        rel = f'history/20261201/snap-00{minute:02}00.json'
        ts = f'2026-12-01T00:{minute:02}:00+08:00'
        snap = json.dumps(dict(ts=ts,devices=[dict(name='fixture')]))
        (self.data/rel).parent.mkdir(parents=True,exist_ok=True)
        (self.data/rel).write_text(snap)
        with closing(sqlite3.connect(self.data/'ops.db')) as con,con:
            con.execute('INSERT INTO snapshots(p,ts) VALUES(?,?)',(rel,ts))
        if publish:
            (self.data/'latest.json').write_text(snap)
            (self.data/'index.json').write_text(json.dumps(dict(snapshots=[dict(p=rel,ts=ts)])))

    def test_location_side_files_excluded_but_metrics_restored(self):
        (self.state/'previous.json').write_text('{}')
        with closing(sqlite3.connect(self.state/'metrics.sqlite3')) as db,db:
            trends.record(db,[power(AT,12)],AT)
            trends.record(db,[],AT+DAY)
        with closing(sqlite3.connect(self.state/'positions.sqlite3')) as db:
            db.execute('PRAGMA journal_mode=DELETE')
            db.execute('CREATE TABLE fixes(site TEXT)')
            db.execute("INSERT INTO fixes VALUES('AP-example')")
            db.commit()
            db.execute("UPDATE fixes SET site='AP-next'")
            self.assertTrue((self.state/'positions.sqlite3-journal').is_file())
            for name in ('access.json','tmpLocation','positions.sqlite3-wal','positions.sqlite3-shm',
                         'positions.sqlite3-mj123','positions.sqlite3.bak','other.sqlite3-journal'):
                (self.state/name).write_text('private fixture')
            result = backup.backup(self.base)
        archive = Path(result['archive'])
        with tarfile.open(archive) as tar:
            self.assertEqual({Path(n).name for n in tar.getnames() if 'metrics-state' in n},
                             {'metrics.sqlite3','previous.json'})
        dest = self.base/'restore'
        backup.restore(archive,dest)
        with closing(sqlite3.connect(dest/'relations/metrics-state/metrics.sqlite3')) as db:
            for hourly in (True,False):
                p, = trends.query(db,'power','device','port',48,hourly,AT+DAY)
                self.assertEqual(p['watts'],12)

    def test_clean_restore_rebuilds_empty_runtime_paths_and_checks_lock(self):
        (self.base/'relations/state').mkdir()
        (self.base/'relations/state/run.lock').touch()
        (self.base/backup.COLLECTION_LOCK).write_text('must not restore old contents')
        archive=Path(backup.backup(self.base)['archive'])
        root=self.base/'restored'
        backup.restore(archive,root)
        self.assertEqual(backup.check_runtime(root)['runtime'],'ok')
        lock=root/backup.COLLECTION_LOCK
        self.assertTrue((root/'relations/state').is_dir())
        self.assertTrue((root/'data/relations').is_dir())
        self.assertEqual(lock.stat().st_size,0)
        if os.name=='posix':
            self.assertEqual(lock.stat().st_mode & 0o777,0o600)
            self.assertEqual((root/'relations/state').stat().st_mode & 0o777,0o700)
            lock.chmod(0o644)
            with self.assertRaises(ValueError):
                backup.check_runtime(root)
            lock.chmod(0o600)
            with lock.open('rb') as held:
                backup.fcntl.flock(held,backup.fcntl.LOCK_EX)
                with self.assertRaises(BlockingIOError):
                    backup.check_runtime(root)
        lock.write_text('unexpected')
        with self.assertRaises(ValueError):
            backup.check_runtime(root)

    def test_failed_runtime_check_does_not_publish_restore(self):
        archive=Path(backup.backup(self.base)['archive'])
        root=self.base/'restored'
        with patch.object(backup,'check_runtime',side_effect=ValueError('not ready')),self.assertRaises(ValueError):
            backup.restore(archive,root)
        self.assertFalse(root.exists())

    def test_copy_racing_a_new_snapshot_retries_only_baseline(self):
        original = backup.online_copy
        copies = []
        def copied(src,dest):
            original(src,dest)
            copies.append(src.name)
            if src.name=='ops.db' and copies.count('ops.db')==1:
                self.snapshot(10)
        with patch.object(backup,'online_copy',side_effect=copied),patch.object(backup.time,'sleep'):
            result = backup.backup(self.base)
        self.assertEqual(copies.count('ops.db'),2)
        self.assertEqual(copies.count('metrics.sqlite3'),1)
        # The pre-trend metrics schema must still be restorable.
        restored = backup.restore(Path(result['archive']),self.base/'restored')
        self.assertEqual(restored,dict(snapshots=2,indexed=1,version=7))

    def test_legacy_journal_is_verified_then_omitted_from_restored_manifest(self):
        original = backup.copy_files
        def legacy_copy(base,stage,sub):
            original(base,stage,sub)
            if sub=='relations':
                (stage/backup.METRICS_STATE/'positions.sqlite3-journal').write_text('fixture')
        with patch.object(backup,'copy_files',side_effect=legacy_copy):
            archive = Path(backup.backup(self.base)['archive'])
        with tarfile.open(archive) as tar:
            self.assertTrue(any(n.endswith('positions.sqlite3-journal') for n in tar.getnames()))
        dest = self.base/'restored'
        backup.restore(archive,dest)
        self.assertFalse((dest/backup.METRICS_STATE/'positions.sqlite3-journal').exists())
        manifest = json.loads((dest/'manifest.json').read_text())
        self.assertFalse(any('positions.sqlite3' in name for name in manifest))
        self.assertTrue(all(backup.digest(dest/name)==sha for name,sha in manifest.items()))

    def test_permanent_latest_mismatch_keeps_previous_archive(self):
        archive = Path(backup.backup(self.base)['archive'])
        (self.data/'latest.json').write_text('{"ts":"newer"}')
        with patch.object(backup.time,'sleep') as sleep,self.assertRaises(backup.SnapshotMismatch):
            backup.backup(self.base)
        self.assertEqual(sleep.call_count,backup.SNAPSHOT_ATTEMPTS-1)
        self.assertEqual(list(archive.parent.glob('*.tgz')),[archive])
        backup.restore(archive,self.base/'restored')

    def test_stale_index_and_latest_cannot_hide_new_database_row(self):
        self.snapshot(10,publish=False)
        with self.assertRaises(backup.SnapshotMismatch):
            backup.verify(self.base)


class RepairIdentity(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data=Path(tmp.name)
        self.db=sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE snapshots(id INTEGER PRIMARY KEY,p,ts,total);
            CREATE TABLE metrics(snap_id,n,model,area,role,alive,up_s,ports,port_up,err_in,err_out,top,
                                 device_id,port_set,quality,uptime_at);
            CREATE TABLE events(id INTEGER PRIMARY KEY,snap_id,ts,device,type,detail);
        """)
        self.original=dict(n='fixture',on=1,up_s=100,ports=8,port_up=4,err_in=2,err_out=1,
                           top=[],id='correct',portSet='set1',quality='complete',uptimeAt='2026-12-12T12:00:00Z')

    def duplicate(self,sid,first,second,original=None):
        filename=f'{sid}.json'
        doc=dict(ts=str(sid),devices=[original or self.original])
        (self.data/filename).write_text(json.dumps(doc),encoding='utf8')
        self.db.execute('INSERT INTO snapshots VALUES (?,?,?,1)',(sid,filename,str(sid)))
        for changes in (first,second):
            d=dict(self.original,**changes)
            self.db.execute("INSERT INTO metrics VALUES (?,'fixture',NULL,NULL,NULL,1,100,8,4,?,1,'[]',?,?,?,?)",
                            (sid,d['err_in'],d['id'],d['portSet'],d['quality'],d['uptimeAt']))
        self.db.commit()

    def test_all_new_fields_select_correct_metric_even_when_counters_match(self):
        for sid,key in enumerate(repair.IDENTITY.values(),1):
            self.duplicate(sid,{key:'wrong'},{})
        with self.db:
            self.assertEqual(repair.repair(self.db,self.data)['archived'],4)
        rows=self.db.execute('SELECT device_id,port_set,quality,uptime_at FROM metrics').fetchall()
        self.assertEqual([tuple(r) for r in rows],[('correct','set1','complete',self.original['uptimeAt'])]*4)
        with self.db:
            self.assertEqual(repair.repair(self.db,self.data)['archived'],0)

    def test_indistinguishable_rows_report_conflict_and_roll_back_other_repairs(self):
        self.duplicate(1,{'id':'wrong'},{})
        self.duplicate(2,{},{})
        with self.assertRaises(repair.RepairConflict) as conflict:
            repair.repair(self.db,self.data)
        self.assertEqual(conflict.exception.report['snapshot'],2)
        self.assertEqual(len(conflict.exception.report['matches']),2)
        self.assertFalse(self.db.in_transaction)
        self.assertEqual(self.db.execute('SELECT count(*) FROM metrics').fetchone()[0],4)

    def test_old_schema_and_old_json_still_use_the_matching_counters(self):
        old={k:v for k,v in self.original.items() if k not in repair.IDENTITY.values()}
        self.duplicate(1,{'err_in':17},{},old)
        for column in repair.IDENTITY:
            self.db.execute('ALTER TABLE metrics DROP COLUMN '+column)
        with self.db:
            self.assertEqual(repair.repair(self.db,self.data)['archived'],1)
        self.assertEqual(self.db.execute('SELECT err_in FROM metrics').fetchone()[0],2)


if __name__=='__main__':
    unittest.main()
