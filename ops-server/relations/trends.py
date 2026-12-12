"""Bounded, compressed time series. All timestamps are actual sample times, in seconds."""
import calendar
from datetime import datetime, timezone
import json
import math
import time
import zlib

DAY = 86400
HOUR = 3600
# Six 10-minute samples or 120 fast samples per hour. None always means missing.
FIELDS = {
    'uplink': ('rx','tx','oper','speed','seconds'),
    'power': ('watts','state','denied','overload','short','link'),
    'budget': ('watts','allocated','capacity','state'),
    'light': ('rxDbm','txDbm','oper'),
}


def pack(rows):
    return zlib.compress(json.dumps(rows, separators=(',', ':'), allow_nan=False).encode(), 3)


def unpack(blob):
    return json.loads(zlib.decompress(blob))


def months_ago(timestamp, months=13):
    dt = datetime.fromtimestamp(timestamp, timezone.utc)
    year, m = divmod(dt.year * 12 + dt.month - 1 - months, 12)
    return int(dt.replace(year=year, month=m+1, day=min(dt.day,calendar.monthrange(year,m+1)[1])).timestamp())


def aggregate(kind, rows):
    out = {}
    for row in rows:
        out.setdefault(row[0] // HOUR * HOUR, []).append(row)
    result = []
    for hour, samples in sorted(out.items()):
        metrics = []
        for col, name in enumerate(FIELDS[kind], 1):
            values = sorted(s[col] for s in samples if s[col] is not None)
            if not values:
                metrics.append(None)
            elif name in ('denied','overload','short'):
                metrics.append([sum(values),len(values)])
            elif name in ('state','oper','link'):
                metrics.append([next(s[col] for s in reversed(samples) if s[col] is not None),len(values),
                                sum(v != (3 if name=='state' and kind=='power' else 1) for v in values)])
            else:
                metrics.append([round(sum(values)/len(values),3),len(values),values[-1],
                                values[math.ceil(.95*len(values))-1],values[0]])
        result.append([hour,len(samples),*metrics])
    return result


def init(db):
    db.execute('CREATE TABLE IF NOT EXISTS signals(id INTEGER PRIMARY KEY, kind TEXT, device TEXT, port TEXT, UNIQUE(kind,device,port))')
    for table in ('detail_blocks','hour_blocks'):
        db.execute('CREATE TABLE IF NOT EXISTS '+table+'(start INTEGER,id INTEGER,payload BLOB,PRIMARY KEY(id,start)) WITHOUT ROWID')
        db.execute('CREATE INDEX IF NOT EXISTS '+table+'_expiry ON '+table+'(start)')
    db.execute('CREATE TABLE IF NOT EXISTS rolled_days(day INTEGER PRIMARY KEY)')


def block_size(kind):
    return 1200 if kind=='uplink' else DAY


def roll_day(db, day, kinds):
    groups = {}
    for sid,payload in db.execute('SELECT id,payload FROM detail_blocks WHERE start>=? AND start<? ORDER BY start',(day,day+DAY)):
        groups.setdefault(sid,[]).extend(unpack(payload))
    db.executemany('INSERT OR REPLACE INTO hour_blocks VALUES(?,?,?)',
                   ((day,sid,pack(aggregate(kinds[sid],rows))) for sid,rows in groups.items()))
    db.execute('INSERT OR IGNORE INTO rolled_days VALUES(?)',(day,))


def record(db, samples, now=None):
    """Group a single poll into small blocks. Finalize only completed UTC days."""
    now = int(time.time() if now is None else now)
    init(db)
    ids = {tuple(r[1:]):r[0] for r in db.execute('SELECT * FROM signals')}
    for kind, device, port, at, values in samples:
        if not port or len(values)!=len(FIELDS[kind]) or not now-1800 <= at <= now+5:
            continue
        key = (kind,device,port)
        if key not in ids:
            ids[key] = db.execute('INSERT INTO signals(kind,device,port) VALUES (?,?,?)',key).lastrowid
        sid = ids[key]
        window = block_size(kind)
        start = at // window * window
        prev = db.execute('SELECT payload FROM detail_blocks WHERE start=? AND id=?',(start,sid)).fetchone()
        rows = unpack(prev[0]) if prev else []
        if rows and at <= rows[-1][0]:
            continue
        rows.append([at,*values])
        db.execute('INSERT OR REPLACE INTO detail_blocks VALUES(?,?,?)',(start,sid,pack(rows)))
    # Leave a full late-arrival window on each new day, even after a restart.
    today = (now-1800)//DAY*DAY
    last = db.execute('SELECT max(day) FROM rolled_days').fetchone()[0]
    if last is not None and last >= today-DAY:
        return
    # After an outage the last live day may still need its hourly summary even
    # if its detail has expired. Seek only days with data, skipping empty gaps.
    oldest = months_ago(today)
    cursor = oldest if last is None else max(oldest,last+DAY)
    kinds = {sid:k[0] for k,sid in ids.items()}
    while cursor < today:
        first = db.execute('SELECT min(start) FROM detail_blocks WHERE start>=? AND start<?',(cursor,today)).fetchone()[0]
        if first is None:
            break
        day = first//DAY*DAY
        roll_day(db,day,kinds)
        cursor = day+DAY
    db.execute('INSERT OR IGNORE INTO rolled_days VALUES(?)',(today-DAY,))
    db.execute('DELETE FROM detail_blocks WHERE start<?',(today-90*DAY,))
    db.execute('DELETE FROM hour_blocks WHERE start<?',(oldest,))
    db.execute('DELETE FROM rolled_days WHERE day<?',(oldest,))


def query(db, kind, device, port, hours, hourly, now=None, *, earliest=None, gaps=None):
    """Both endpoints are inclusive. Historical API calls pass today's retention floor."""
    now = int(time.time() if now is None else now)
    if earliest is None:
        earliest = months_ago(now) if hourly else now-90*DAY
    start = max(now-hours*HOUR, earliest)
    if start > now:
        return []
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='signals'").fetchone():
        return []
    found = db.execute('SELECT id FROM signals WHERE kind=? AND device=? AND port=?',(kind,device,port)).fetchone()
    if not found:
        return []
    sid = found[0]
    rows = []
    window = block_size(kind)
    def detail(low, high):
        for (blob,) in db.execute('SELECT payload FROM detail_blocks WHERE id=? AND start BETWEEN ? AND ? ORDER BY start',
                                  (sid,low//window*window,high//window*window)):
            yield from (r for r in unpack(blob) if low<=r[0]<=high)

    raw_start = start
    if hourly:
        for day, blob in db.execute('SELECT start,payload FROM hour_blocks WHERE id=? AND start BETWEEN ? AND ? ORDER BY start',
                                    (sid,start//DAY*DAY,now//DAY*DAY)):
            for bucket in unpack(blob):
                at, total = bucket[:2]
                low, high = max(start,at), min(now,at+HOUR-1)
                if high < low:
                    continue
                if high-low == HOUR-1:
                    rows.append(bucket)
                    continue
                # Whole-hour totals cannot be prorated. Rebuild the clipped
                # boundary from detail or report its absence after expiry.
                samples = list(detail(at,at+HOUR-1))
                if len(samples) != total:
                    if gaps is not None:
                        gaps.append(dict(start=low,end=high,reason='partial-hour-detail-unavailable'))
                    continue
                rows.extend(aggregate(kind,(r for r in samples if low<=r[0]<=high)))
            raw_start = day+DAY
    raw = list(detail(raw_start,now)) if raw_start<=now else []
    if not hourly:
        return [dict(zip(('at',*FIELDS[kind]),r)) for r in raw]
    rows.extend(aggregate(kind,raw))
    points = []
    for at,total,*metrics in rows:
        item = dict(at=max(start,at), samples=total)
        if at<start or at+HOUR-1>now:
            item['partialHour']=True
        for name, vals in zip(FIELDS[kind],metrics):
            item[name] = vals[0] if vals else None
            item[name+'Count'] = vals[1] if vals else 0
            if vals and len(vals)==5:
                item.update({name+'Max':vals[2],name+'P95':vals[3],name+'Min':vals[4]})
            if vals and len(vals)==3:
                item[name+'OtherCount']=vals[2]
        points.append(item)
    return points
