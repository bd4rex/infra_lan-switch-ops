"""Synthetic AP transitions, LLDP mappings and speed continuity."""
import json
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'relations'))
import ap_health as health

NOW = 1797091200
MAC = '02:00:00:00:00:01'
OTHER = '02:00:00:00:00:02'


def iso(at):
    return datetime.fromtimestamp(at, timezone.utc).isoformat()


def device(at=NOW, speed=100):
    port = dict(index='8', key='port8', name='2', link=1, watts=6.5, speed=speed)
    return dict(id='S', seriesKey='switch', name='SW', seenAt=iso(at),
                power=dict(at=iso(at), ports=[port], groups=[]))


def relations(at=NOW, address=MAC):
    edge = dict(a='S', b='peer', aPort='2', bPort='MAC '+address, seenAt=iso(at),
                kind='lldp', current=True)
    return dict(finishedAt=iso(at), attempt={'status':'completed'}, edges=[edge],
                nodes=[dict(id='peer', name='Hall', role='无线 AP')])


class APHealth(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.ap = dict(id='1', name='Hall', online=True, mac=MAC, clients=3, seenAt=iso(NOW))
        self.ac = dict(id='AC', name='AC-1', kind='aruba-ac', seriesKey='ac-key',
                       seenAt=iso(NOW), aps=[self.ap])
        self.d, self.rel = device(), relations()

    def rows(self):
        return health.summarize(self.db, {'controllers':[self.ac]}, {'devices':[self.d]},
                                self.rel, NOW)['rows']

    def timeline(self, points):
        self.db.execute('CREATE TABLE aps(controller TEXT,ap TEXT,at INTEGER,online INTEGER)')
        self.db.executemany('INSERT INTO aps VALUES (?,?,?,?)',
                            [('ac-key','1',NOW+offset,status) for offset,status in points])
        self.db.execute("INSERT INTO aps VALUES ('other','1',?,0)", (NOW-100,))

    def test_first_start_and_read_only_queries(self):
        self.db.execute('PRAGMA query_only=ON')
        r, = self.rows()
        self.assertEqual((r['samples'],r['drops'],r['timeline']),(0,0,[]))
        self.assertEqual((r['speed'],r['slow'],r['downgraded']),(100,True,False))
        self.assertEqual((r['deviceId'],r['port'],r['index'],r['watts']),('S','2','8',6.5))
        self.assertIsNone(r['previousSpeed'])
        self.assertIsNone(r['lastDrop'])

    def test_counts_only_two_hour_adjacent_transitions(self):
        self.timeline([(-7201,1),(-7200,0),(-6000,1),(-5100,0),(-4500,1),
                       (-3600,None),(-3000,0),(-2400,1),(-1200,0),(-600,1),(0,0),(1,1)])
        row, = self.rows()
        self.assertEqual((row['drops'],row['changes'],row['samples'],row['lastDrop']),(2,5,9,NOW))
        self.assertEqual(len(row['timeline']),10)
        self.assertTrue(row['frequent'])
        self.assertEqual(row['eventType'],'offline')

    def test_retained_missing_and_stale_do_not_create_drops(self):
        self.timeline([(-2400,1),(-1200,0),(-600,None)])
        self.ap.update(online=False,retained=True)
        self.ap['seenAt'] = iso(NOW-600)
        self.ac['aps'].append(dict(id='2',name='Elsewhere',seenAt=iso(NOW-1201),online=True))
        r,s = self.rows()
        self.assertEqual((r['drops'],r['online'],r['clients']),(0,None,None))
        self.assertFalse(r['frequent'])
        self.assertIsNone(s['online'])
        self.assertIsNone(s['speed'])
        self.assertTrue(s['speedReason'])

    def test_h3c_non_run_is_distinct_from_aruba_offline(self):
        self.timeline([(-600,1),(0,0)])
        table = dict(table='hh3cDot11APObjectStatusEntry',status='complete')
        self.ac.update(kind='h3c-ac',coverage=[table])
        self.ap.update(state='config',online=False)
        row, = self.rows()
        self.assertEqual((row['eventType'],row['online'],row['drops']),('leftRun',False,1))
        self.assertFalse(row['frequent'])
        table['status'] = 'partial'
        self.assertIsNone(health.observed_online(self.ac,self.ap))
        table['status'] = 'complete'
        self.ap['state'] = 999
        self.assertIsNone(health.observed_online(self.ac,self.ap))

    def test_name_requires_ap_role_and_no_address_conflict(self):
        self.rel = relations(address=OTHER)
        self.assertIsNone(self.rows()[0]['deviceId'])
        self.rel['edges'][0]['bPort'] = 'eth0'
        self.assertIn('同名',self.rows()[0]['basis'])
        self.rel['nodes'][0]['role'] = '交换机'
        self.assertIsNone(self.rows()[0]['deviceId'])
        self.rel = relations()
        self.ac['aps'].append(dict(self.ap,id='2'))
        self.assertTrue(all(r['deviceId'] is None for r in self.rows()))

    def test_ambiguous_or_stale_lldp_never_selects_a_port(self):
        for extra in [dict(aPort='3'),dict(b='second',bPort='other')]:
            self.rel = relations()
            self.rel['edges'].append(dict(self.rel['edges'][0],**extra))
            self.assertIsNone(self.rows()[0]['deviceId'])
        for patch_edge in [dict(current=False),dict(seenAt=iso(NOW-3901)),dict(kind='fdb')]:
            self.rel = relations()
            self.rel['edges'][0].update(patch_edge)
            self.assertIsNone(self.rows()[0]['speed'])

    def test_speed_requires_current_link_and_positive_numeric_sample(self):
        for speed,link in [(True,1),('100',1),(100,2),(0,1),(None,1)]:
            self.d = device(speed=speed)
            self.d['power']['ports'][0]['link'] = link
            row, = self.rows()
            self.assertEqual((row['speed'],row['slow'],row['downgraded']),(None,False,False))
            self.assertTrue(row['speedReason'])
        self.d = device(NOW-1201)
        self.assertIsNone(self.rows()[0]['speed'])
        self.d = dict(device(),retained=True)
        self.assertIsNone(self.rows()[0]['speed'])

    def test_same_mac_consecutive_speeds_and_retention(self):
        before = NOW-600
        health.save_speed(self.db,[device(before,1000)],relations(before),before)
        health.save_speed(self.db,[self.d],self.rel,NOW)
        health.save_speed(self.db,[self.d],self.rel,NOW)
        row, = self.rows()
        self.assertEqual((row['previousSpeed'],row['previousSpeedAt'],row['downgraded']),(1000,before,True))
        self.assertEqual(self.db.execute('SELECT count(*) FROM port_speed').fetchone()[0],2)
        health.save_speed(self.db,[],now=NOW+7*86400+1)
        self.assertEqual(self.db.execute('SELECT count(*) FROM port_speed').fetchone()[0],0)

    def test_prior_occupant_missing_link_gap_and_port_replacement_are_not_downgrades(self):
        for gap,addr,speed,key in [(600,OTHER,1000,'port8'),(901,MAC,1000,'port8'),
                                   (600,MAC,1000,'other'),(600,MAC,None,'port8')]:
            before = NOW-gap
            previous = device(before,speed)
            previous['power']['ports'][0]['key'] = key
            health.save_speed(self.db,[previous],relations(before,addr),before)
            health.save_speed(self.db,[self.d],self.rel,NOW)
            row, = self.rows()
            self.assertFalse(row['downgraded'])
            self.assertIsNone(row['previousSpeed'])
            self.db.execute('DELETE FROM port_speed')
        health.save_speed(self.db,[self.d],relations(address=OTHER),NOW)
        self.assertIsNone(self.rows()[0]['speed'])

    @unittest.skipUnless(sys.platform.startswith('linux'), 'collector requires flock')
    def test_collector_persists_samples_in_same_history_database(self):
        import collect_metrics as metrics
        with tempfile.TemporaryDirectory() as temp, patch.object(metrics.time,'time',return_value=NOW), \
                patch.object(metrics.shutil,'disk_usage',return_value=type('Space',(),{'free':10*2**30})):
            path = Path(temp)/'relations.json'
            path.write_text(json.dumps(self.rel))
            p = self.d['power']['ports'][0]
            p.update(state=3,denied=0,overload=0,short=0)
            metrics.history(Path(temp),[self.d],[self.ac],path)
            db = sqlite3.connect(Path(temp)/'metrics.sqlite3')
            try:
                self.assertEqual(db.execute('SELECT speed,peer IS NOT NULL FROM port_speed').fetchone(),(100,1))
                self.assertEqual(db.execute('SELECT online FROM aps').fetchone(),(1,))
            finally:
                db.close()
