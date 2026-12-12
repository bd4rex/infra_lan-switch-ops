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
import trends

spec = importlib.util.spec_from_file_location('ops_backup',ROOT/'collector/backup.py')
backup = importlib.util.module_from_spec(spec)
if os.name == 'nt':
    # The production lock is POSIX-only. Keep SQLite, tar and filesystem I/O real.
    lock = SimpleNamespace(LOCK_EX=2,LOCK_NB=4,flock=lambda *_: None)
    with patch.dict(sys.modules,fcntl=lock):
        spec.loader.exec_module(backup)
else:
    spec.loader.exec_module(backup)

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


if __name__=='__main__':
    unittest.main()
