import sqlite3
import sys
import unittest
from unittest.mock import patch
import time
from pathlib import Path
from datetime import datetime, timezone
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'relations'))
import fast_links
import power
import trends
import position_history as positions


def device(t, count=4, uptime=5000):
    data=dict(seriesKey='d',model='2930F',seenAt=t,uptime=uptime,
        interfaces={'rows':[dict(type=6,name='2',index='8',seriesKey='port8',oper=1,discontinuity=0)]},
        tables={'pethPsePortEntry':dict(rows=[dict(index='1.2',values=dict(pethPsePortDetectionStatus=3,pethPsePortPowerDeniedCounter=count))]),
          'hpicfPoePethPsePortEntry':dict(rows=[dict(index='1.2',values=dict(hpicfPoePethPsePortActualPower=6505))])})
    return data


class Power(unittest.TestCase):
    def test_power_units_mapping_and_reboot(self):
        old=device('2026-12-12T11:00:00+08:00')
        power.normalize(old,{})
        row=old['power']['ports'][0]
        self.assertEqual((row['index'],row['watts'],row['denied']),('8',6.505,None))
        for count,up,expected in [(7,5600,3),(7,200,None),(1,5600,None),(4,5600,0)]:
            d=device('2026-12-12T11:10:00+08:00',count,up)
            power.normalize(d,old)
            self.assertEqual(d['power']['ports'][0]['denied'],expected)

    def test_missing_power_and_unknown_index(self):
        d=device('2026-12-12T11:00:00+08:00')
        d['model']='other'
        d['tables'].pop('hpicfPoePethPsePortEntry')
        power.normalize(d,{})
        item=d['power']['ports'][0]
        self.assertIsNone(item['index'])
        self.assertIsNone(item['watts'])
        self.assertIsNone(power.watts(2147483647))
        self.assertEqual(power.watts(0),0)


class Rates(unittest.TestCase):
    def test_identity_restart_gap_and_wrap(self):
        meta=dict(name='A',index='7',seriesKey='P')
        base=fast_links.derive(meta,[10,10,0,1,b'A',1000],2000,10,None)
        for stamp,uptime,reset,rx,speed,expected in [(40,2030,0,385,1000,100),(40,1,0,385,1000,None),
                    (40,2030,3,385,1000,None),(40,2030,0,3,1000,None),(40,2030,0,385,100,None),
                    (70,2060,0,385,1000,None)]:
            p=fast_links.derive(meta,[rx,20,reset,1,b'A',speed],uptime,stamp,base)
            self.assertEqual(p['rxBps'],expected)
        self.assertIsNone(fast_links.derive(meta,[385,10,0,1,b'B',1000],2030,40,base))

    def test_timeout_resumes_only_failed_batch_with_one_retry(self):
        meta=[dict(name="A",index=str(i),seriesKey=str(i)) for i in range(6)]
        values=[(None,v) for v in [2000,20,20,0,1,b'A',1000]]
        target=('192.0.2.1','id','dev',meta)
        args=(target,'example',{},time.monotonic()+8)
        error=fast_links.ReadError('no validated response')
        with patch.object(fast_links.Reader,'request',side_effect=[
                values+values[1:]*4,error,values]) as get:
            result=fast_links.read_device(*args)
            self.assertEqual((len(result[2]),result[4]),(6,1))
            self.assertEqual(get.call_args_list[1],get.call_args_list[2])
            self.assertNotEqual(get.call_args_list[0],get.call_args_list[2])
        with patch.object(fast_links.Reader,'request',side_effect=error) as get:
            self.assertFalse(fast_links.read_device(*args)[2])
            self.assertEqual(get.call_count,3)  # Two batches and a single retry across the device.

    def test_hour_and_expiry(self):
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        at=1797091200//86400*86400
        for i in range(3):
            sample=('power','d','p',at+i*600,[None if i==0 else 4*i,3,i,None,None,1])
            trends.record(db,[sample,sample],now=sample[3])
        trends.record(db,[],now=at+90000)
        data=trends.query(db,'power','d','p',48,True,at+91000)
        self.assertEqual(len(data),1)
        self.assertEqual([data[0][k] for k in ('samples','watts','wattsMax','wattsCount','denied')],[3,6,8,2,3])
        self.assertEqual(len(trends.query(db,'power','d','p',48,False,at+91000)),3)
        self.assertEqual(trends.query(db,'power','other','p',48,True,at+91000),[])
        trends.record(db,[],now=at+92*86400)
        self.assertEqual(db.execute('SELECT count(*) FROM detail_blocks').fetchone()[0],0)
        self.assertTrue(trends.query(db,'power','d','p',24*100,True,at+92*86400))
        trends.record(db,[],now=at+435*86400)
        self.assertFalse(trends.query(db,'power','d','p',24*500,True,at+435*86400))

    def test_calendar_months(self):
        dt=datetime(2026,3,31,tzinfo=timezone.utc)
        self.assertEqual(datetime.fromtimestamp(trends.months_ago(dt.timestamp()),timezone.utc).date().isoformat(),'2025-02-28')

class Position(unittest.TestCase):
    def test_privacy_move_repeat_gap_and_expiry(self):
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        t=1797091200
        client='02:00:00:00:00:01'
        for offset,ap in [(0,'AP-1'),(600,'AP-1'),(600,'AP-1'),(1200,'AP-2'),(10800,'AP-2')]:
            positions.save(db,[(client,t+offset,'wifi','scope','AC',ap,'SSID',22)],t+offset)
        self.assertEqual(len(positions.lookup(db,client,t+10800)),3)
        self.assertEqual(len(positions.lookup(db,client,t+10800,True)),4)
        self.assertNotIn(client,' '.join(db.iterdump()))
        positions.save(db,[],t+8*86400)
        self.assertEqual(len(positions.lookup(db,client,t+8*86400,True)),0)
        self.assertEqual(len(positions.lookup(db,client,t+8*86400)),3)
        positions.save(db,[],t+91*86400)
        self.assertEqual(db.execute('SELECT count(*) FROM changes').fetchone()[0],0)

    def test_wired_requires_two_recent_observers(self):
        at='2026-12-12T00:00:00+08:00'
        now=positions.epoch(at)
        src=dict(pollStatus='ok',observedAt=at,apiAt=at)
        feed=dict(generatedAt=at,devices=[dict(key='S',nativeId='n',sources={k:src for k in ('netdisco','librenms')})])
        loc=dict(seed='S',port='1',accessHint=True,reports=dict(netdisco=at,librenms=at))
        candidate=dict(id='i',locations=[loc],locationStatus='唯一接入口线索')
        args=(feed,[candidate],[dict(id='i',mac='02:00:00:00:00:01')],{'n':dict(name='switch',scope='default')})
        self.assertEqual(len(list(positions.wired(*args,now))),1)
        self.assertFalse(list(positions.wired(*args,now+8000)))
        loc['reports'].pop('netdisco')
        self.assertFalse(list(positions.wired(*args,now)))
