#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""服务器侧只读巡检 v3 —— SQLite 存储，面向 3 万份快照（约 6 个月）。

存储设计（/srv/ops-dashboard/data）：
  ops.db            系统记录（SQLite，WAL）：snapshots / metrics / events 三张表
                    snapshots  每轮一行（时间、路径、总量）
                    metrics    每轮 × 90 设备（状态、端口、错误计数、Top 端口）
                    events     相邻两轮对比推导（离线/重启/新增错误/端口down/计数回落）
  history/YYYYMMDD/snap-HHMMSS.json   快照原文（页面按需拉取的明细层）
  index.json        最近 3 天（432 份）窗口导出，页面常驻
  rollup.json       按天汇总导出（长期趋势）
  events.json       最近事件导出（服务器端全量相邻对计算，非仅最近 6 对）
  latest.json       最近一份快照

保留：份数上限 30000（10 分钟一轮 ≈ 6.9 个月）；DB 删行 + 删对应 JSON + 清空日期目录。
健壮性：flock 防并发；事务 + 原子写 JSON；WAL；auto_vacuum=INCREMENTAL；日志超限截断。
运行：用户级 crontab 每 10 分钟；SNMP 只读，不写设备。
"""
import hashlib, json, os, re, sqlite3, socket, random, time, fcntl, datetime
from concurrent.futures import ThreadPoolExecutor

BASE = os.path.dirname(os.path.abspath(__file__))
TARGETS = os.path.join(BASE, 'targets.json')
DATA = '/srv/ops-dashboard/data'
HIST = os.path.join(DATA, 'history')
DB = os.path.join(DATA, 'ops.db')
LOG = os.path.join(BASE, 'run.log')
LOCK = os.path.join(BASE, '.inspect.lock')
def configured_community():
    value = os.environ.get('SNMP_COMMUNITY')
    if value:
        return value
    try:
        with open(os.path.join(BASE, '.snmp-community'), encoding='utf-8') as fh:
            return fh.read().rstrip('\r\n')
    except FileNotFoundError:
        path = os.path.join(BASE, '..','relations','site','.snmp-community')
        if os.path.isfile(path):
            with open(path,encoding='utf-8') as fh:
                return fh.read().rstrip('\r\n')
        return ''

COMMUNITY = configured_community()
TIMEOUT = 1.8
KEEP = 30000
INDEX_WINDOW = 432
EVENTS_EXPORT = 1500
LOG_MAX = 5 * 1024 * 1024

# ---------- 极简 SNMPv2c ----------
def _len(n):
    if n < 128: return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, 'big')
    return bytes([0x80 | len(b)]) + b

def T(tag, val): return bytes([tag]) + _len(len(val)) + val

def I(v):
    if v >= 0:
        b = v.to_bytes(max(1, (v.bit_length() + 8) // 8), 'big')
    else:
        b = v.to_bytes(4, 'big', signed=True)
    return T(0x02, b)

def OID(s):
    p = [int(x) for x in s.strip('.').split('.')]
    out = bytearray([p[0] * 40 + p[1]])
    for x in p[2:]:
        st = [x & 0x7f]; x >>= 7
        while x: st.append((x & 0x7f) | 0x80); x >>= 7
        out += bytes(reversed(st))
    return T(0x06, bytes(out))

def _tlv(b, i):
    tag = b[i]; i += 1; l = b[i]; i += 1
    if l & 0x80:
        n = l & 0x7f; l = int.from_bytes(b[i:i + n], 'big'); i += n
    return tag, b[i:i + l], i + l

def _oid(b):
    if not b: return []
    out = [b[0] // 40, b[0] % 40]; i = 1
    while i < len(b):
        v = 0
        while i < len(b):
            c = b[i]; i += 1; v = (v << 7) | (c & 0x7f)
            if not c & 0x80: break
        out.append(v)
    return out

def _val(tag, b):
    if tag == 0x04:
        try: return b.decode('utf-8', 'replace')
        except: return b.hex()
    if tag == 0x43: return int.from_bytes(b, 'big') / 100.0
    if tag in (0x02, 0x41, 0x42): return int.from_bytes(b, 'big', signed=(tag == 0x02))
    if tag == 0x06: return '.'.join(str(x) for x in _oid(b))
    return None

def req(ip, oid, bulk=0, timeout=TIMEOUT, advance=False):
    rid = random.randint(1, 1 << 30)
    vb = T(0x30, OID(oid) + T(0x05, b''))
    tag = 0xA5 if bulk else (0xA1 if advance else 0xA0)
    pdu = T(tag, I(rid) + I(0) + I(bulk) + T(0x30, vb))
    msg = T(0x30, I(1) + T(0x04, COMMUNITY.encode()) + pdu)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(timeout)
    try:
        s.sendto(msg, (ip, 161)); data, _ = s.recvfrom(65535)
        _, val, _ = _tlv(data, 0)
        items = []; j = 0
        while j < len(val):
            t2, v2, j = _tlv(val, j); items.append((t2, v2))
        p = []; pj = 0
        while pj < len(items[2][1]):
            t3, v3, pj = _tlv(items[2][1], pj); p.append((t3, v3))
        if int.from_bytes(p[1][1], 'big'): return []
        vbl = p[3][1]; k = 0; out = []
        while k < len(vbl):
            t4, v4, k = _tlv(vbl, k)
            sub = []; m = 0
            while m < len(v4):
                t5, v5, m = _tlv(v4, m); sub.append((t5, v5))
            out.append(('.'.join(str(x) for x in _oid(sub[0][1])), _val(sub[1][0], sub[1][1])))
        return out
    except (socket.timeout, Exception):
        return None
    finally:
        s.close()

def get(ip, oid):
    r = req(ip, oid)
    if not r: return None
    for o, v in r:
        if o == oid: return v
    return None

def read_column(ip, base, limit=400, reps=25):
    out = []
    cur = base
    bulk = True
    while len(out) < limit:
        result = req(ip, cur, bulk=reps) if bulk else req(ip, cur, advance=True)
        if not result:
            if bulk:
                bulk = False
                continue
            return out, False
        for oid, value in result:
            if not oid.startswith(base + '.'):
                return out, bool(out)
            if value is None or tuple(map(int, oid.split('.'))) <= tuple(map(int, cur.split('.'))):
                return out, False
            out.append((oid, value))
            cur = oid
            if len(out) >= limit:
                return out, False
    return out, False


def walk(ip, base, limit=400, reps=25):
    return read_column(ip, base, limit, reps)[0]


def is_platform(dev):
    return '2930f' in ((dev.get('model') or '') + ' ' + (dev.get('n') or '')).lower()


def identity(dev):
    return hashlib.sha256('\0'.join(('registered', dev.get('scope', 'default'), dev['ip'])).encode()).hexdigest()[:22]


def unavailable(dev):
    return dict(n=dev['n'], id=identity(dev), on=0, up_s=None, ports=None, port_up=None,
                err_in=None, err_out=None, top=[], model=dev.get('model'), role=dev.get('role'),
                area=dev.get('area'), plat=int(is_platform(dev)), quality='unavailable')


def poll(dev):
    ip = dev['ip']
    up = get(ip, '1.3.6.1.2.1.1.3.0')
    row = unavailable(dev)
    if not isinstance(up, (int, float)):
        return row
    row.update(on=1, up_s=int(up), quality='partial',
               uptimeAt=datetime.datetime.now().astimezone().isoformat(timespec='seconds'))
    cols = {}
    complete = {}
    for num, key in (('2', 'p'), ('7', 'a'), ('8', 'o'), ('14', 'i'), ('20', 'e')):
        values, complete[key] = read_column(ip, '1.3.6.1.2.1.2.2.1.' + num)
        for oid, value in values:
            cols.setdefault(oid.rsplit('.', 1)[1], {})[key] = value
    if not complete['p']:
        return row
    ph = {k: v for k, v in cols.items() if v.get('p') and not re.match(
        r'^(Vlan|Bridge-Aggregation|Route-Aggregation|LoopBack|InLoopBack|Register-Tunnel|NULL|Switch loopback)', v['p'], re.I)}
    if not ph:
        return row
    row['ports'] = len(ph)
    row['portSet'] = hashlib.sha256(json.dumps(sorted((k,v['p']) for k,v in ph.items())).encode()).hexdigest()[:20]
    for field, key in [('port_up','o'), ('err_in','i'), ('err_out','e')]:
        if complete[key] and all(type(v.get(key)) is int and v[key] >= 0 for v in ph.values()):
            row[field] = sum(v[key] == 1 if key == 'o' else v[key] for v in ph.values())
    if row['err_in'] is not None and row['err_out'] is not None:
        top = sorted(ph.values(), key=lambda v: -(v['i'] + v['e']))[:3]
        row['top'] = [dict(p=v['p'], i=v['i'], o=v['e']) for v in top if v['i']+v['e']]
        if row['port_up'] is not None:
            row['quality'] = 'complete'
    return row


# ---------- 数据库 ----------
SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT UNIQUE, day TEXT, p TEXT,
  total INT, online INT, offline INT, ports INT, port_up INT,
  err_in INT, err_out INT, elapsed REAL);
CREATE TABLE IF NOT EXISTS metrics(
  snap_id INT, n TEXT, model TEXT, role TEXT, area TEXT,
  alive INT, up_s INT, ports INT, port_up INT, err_in INT, err_out INT, top TEXT);
CREATE INDEX IF NOT EXISTS idx_metrics_snap ON metrics(snap_id);
CREATE INDEX IF NOT EXISTS idx_metrics_n ON metrics(n);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snap_id INT, ts TEXT, device TEXT, type TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_events_snap ON events(snap_id);
"""

def db_open():
    con = sqlite3.connect(DB, timeout=20)
    cur = con.cursor()
    try:
        cur.execute('PRAGMA journal_mode=WAL')
        cur.execute('PRAGMA busy_timeout=10000')
        cur.execute('PRAGMA auto_vacuum=INCREMENTAL')
    except sqlite3.Error:
        pass
    cur.executescript(SCHEMA)
    fields={r[1] for r in con.execute("PRAGMA table_info(metrics)")}
    for col in ("device_id","port_set","quality","uptime_at"):
        if col not in fields:
            con.execute("ALTER TABLE metrics ADD COLUMN "+col+" TEXT")
    con.execute("CREATE UNIQUE INDEX IF NOT EXISTS one_metric ON metrics(snap_id,n)")
    con.commit()
    return con

def db_insert_snapshot(con, snap, rel):
    c = snap['counts']
    cur = con.execute(
        'INSERT OR IGNORE INTO snapshots(ts,day,p,total,online,offline,ports,port_up,err_in,err_out,elapsed)'
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        (snap['ts'], rel.split('/')[1], rel, c['total'], c['online'], c['offline'],
         c['ports'], c['port_up'], c['err_in'], c['err_out'], snap.get('elapsed')))
    sid = cur.lastrowid
    if cur.rowcount == 0:
        sid = con.execute('SELECT id FROM snapshots WHERE ts=?', (snap['ts'],)).fetchone()[0]
        return sid, False
    con.executemany(
        'INSERT INTO metrics(snap_id,n,model,role,area,alive,up_s,ports,port_up,err_in,err_out,top,device_id,port_set,quality,uptime_at)'
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [(sid, d['n'], d.get('model'), d.get('role'), d.get('area'), d['on'],
          d.get('up_s'), d['ports'], d['port_up'], d['err_in'], d['err_out'],
          json.dumps(d.get('top') or [], ensure_ascii=False),d.get('id'),d.get('portSet'),d.get('quality'),d.get('uptimeAt')) for d in snap['devices']])
    return sid, True

def db_prev_metrics(con, sid):
    row = con.execute('SELECT id FROM snapshots WHERE id<? ORDER BY id DESC LIMIT 1', (sid,)).fetchone()
    if not row:
        return None, None
    pid = row[0]
    ts = con.execute('SELECT ts FROM snapshots WHERE id=?', (pid,)).fetchone()[0]
    m = {}
    for r in con.execute('SELECT n,alive,up_s,ports,port_up,err_in,err_out,device_id,port_set,quality,uptime_at FROM metrics WHERE snap_id=?', (pid,)):
        m[r[0]] = dict(on=r[1], up_s=r[2], ports=r[3], port_up=r[4], err_in=r[5], err_out=r[6],id=r[7],portSet=r[8],quality=r[9],uptimeAt=r[10])
    return m, ts

def interval_seconds(a, b):
    try:
        return (datetime.datetime.fromisoformat(b)-datetime.datetime.fromisoformat(a)).total_seconds()
    except (TypeError, ValueError):
        return None

def adjacent(a, b):
    return 0 < (interval_seconds(a, b) or 0) <= 900


def same_ports(a, b):
    return (a.get('id') == b.get('id') and a.get('portSet') == b.get('portSet')
            and a.get('ports') == b.get('ports') and (b.get('ports') or 0) > 0)


def observations(a, b, snapshot_seconds=None):
    if not a or a.get('id') != b.get('id'):
        return []
    if not b['on']:
        return [('离线','')] if a['on'] else []
    if not a['on']:
        return [('恢复应答','本轮重新建立计数基线')]
    if a.get('up_s') is None or b.get('up_s') is None:
        return []
    # A second reboot shortly after the previous one can increase sysUpTime.
    # Use the GET times, not the end of a variable-length whole-site walk.
    elapsed = interval_seconds(a.get('uptimeAt'), b.get('uptimeAt'))
    if elapsed is not None and not 0 < elapsed <= 900:
        return []
    if (b['up_s'] < a['up_s'] or
            (elapsed is not None and b['up_s'] - a['up_s'] + 5 < elapsed) or
            (elapsed is None and snapshot_seconds is not None and b['up_s'] + 5 < snapshot_seconds)):
        return [('重启', '启动时长 %d → %d 秒' % (a['up_s'], b['up_s']))]
    if not same_ports(a,b):
        return []
    rows=[]
    if all(isinstance(r.get(k),int) for r in (a,b) for k in ('err_in','err_out')):
        di,do = b['err_in']-a['err_in'],b['err_out']-a['err_out']
        plat = b.get('plat') or is_platform(b)
        if min(di,do)<0:
            if not plat:
                rows.append(('计数回落','计数器可能清零或回绕，本区间不计算错误增量'))
        elif di or do:
            rows.append(('平台计数' if plat else '新增错误', '入 +%d / 出 +%d' % (di,do)))
    if all(isinstance(r.get('port_up'),int) for r in (a,b)) and b['port_up']<a['port_up']:
        rows.append(('活跃口数下降', 'up %d → %d' % (a['port_up'], b['port_up'])))
    return rows


def db_events(con, sid, ts, devices, prev, prev_ts=None):
    rows = []
    if prev_ts is None:
        rec = con.execute('SELECT ts FROM snapshots WHERE id<? ORDER BY id DESC LIMIT 1',(sid,)).fetchone()
        prev_ts = rec[0] if rec else None
    seconds = interval_seconds(prev_ts, ts)
    if seconds is not None and 0 < seconds <= 900:
        for b in devices:
            rows.extend((sid,ts,b['n'],kind,detail) for kind,detail in observations((prev or {}).get(b['n']),b,seconds))
    if rows:
        con.executemany('INSERT INTO events(snap_id,ts,device,type,detail) VALUES (?,?,?,?,?)', rows)
    return rows

def db_retention(con):
    """按份数保留 KEEP：删旧行、删旧 JSON、清空日期目录。返回 (保留份数, 删除份数)。"""
    row = con.execute('SELECT COUNT(*) FROM snapshots').fetchone()
    total = row[0]
    if total <= KEEP:
        return total, 0
    cut = con.execute('SELECT id FROM snapshots ORDER BY id DESC LIMIT 1 OFFSET ?', (KEEP - 1,)).fetchone()[0]
    doomed = con.execute('SELECT p FROM snapshots WHERE id<?', (cut,)).fetchall()
    n = len(doomed)
    con.execute('DELETE FROM metrics WHERE snap_id<?', (cut,))
    con.execute('DELETE FROM events WHERE snap_id<?', (cut,))
    con.execute('DELETE FROM snapshots WHERE id<?', (cut,))
    for (p,) in doomed:
        try: os.remove(os.path.join(DATA, p))
        except OSError: pass
    for d in day_dirs():
        try:
            if not os.listdir(os.path.join(HIST, d)):
                os.rmdir(os.path.join(HIST, d))
        except OSError:
            pass
    try: con.execute('PRAGMA incremental_vacuum')
    except sqlite3.Error: pass
    return total - n, n

# ---------- 导出 ----------
def atomic_json(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(obj, fh, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, path)

def day_dirs():
    try:
        return sorted(d for d in os.listdir(HIST)
                      if re.fullmatch(r'\d{8}', d) and os.path.isdir(os.path.join(HIST, d)))
    except FileNotFoundError:
        return []

def export_index(con):
    rows = con.execute(
        'SELECT id,ts,p,total,online,offline,ports,port_up,err_in,err_out'
        ' FROM (SELECT * FROM snapshots ORDER BY id DESC LIMIT ?) ORDER BY id', (INDEX_WINDOW,)).fetchall()
    snaps = [dict(id=r[0], p=r[2], file=r[2].split('/')[-1], ts=r[1],
                  total=r[3], online=r[4], offline=r[5], ports=r[6],
                  port_up=r[7], err_in=r[8], err_out=r[9]) for r in rows]
    kept = con.execute('SELECT COUNT(*) FROM snapshots').fetchone()[0]
    idx = dict(generated=datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
               count=len(snaps), kept=kept, window=INDEX_WINDOW, snapshots=snaps)
    atomic_json(os.path.join(DATA, 'index.json'), idx)
    return idx

def export_rollup(con):
    out = []
    for r in con.execute('SELECT day,ts,total,online,ports,port_up,err_in,err_out,id'
                         ' FROM snapshots ORDER BY id'):
        day, ts, total, online, ports, port_up, err_in, err_out, sid = r
        if out and out[-1]['d'] == day:
            e = out[-1]
            e['n'] += 1; e['last'] = ts
            e['online_min'] = min(e['online_min'], online); e['online_max'] = max(e['online_max'], online)
            e['port_up_min'] = min(e['port_up_min'], port_up); e['port_up_max'] = max(e['port_up_max'], port_up)
            e['err_in_last'] = err_in; e['err_out_last'] = err_out
        else:
            out.append(dict(d=day, n=1, first=ts, last=ts, total=total,
                            online_min=online, online_max=online,
                            port_up_min=port_up, port_up_max=port_up,
                            err_in_first=err_in, err_in_last=err_in, err_out_last=err_out))
    roll = dict(generated=datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
                days=out, total_files=sum(e['n'] for e in out))
    atomic_json(os.path.join(DATA, 'rollup.json'), roll)
    return roll

def export_events(con):
    rows = con.execute('SELECT snap_id,ts,device,type,detail FROM events ORDER BY id DESC LIMIT ?',
                       (EVENTS_EXPORT,)).fetchall()
    keys = {(r[0], r[2], r[3]):r[1] for r in rows}
    prior = {}
    if rows:
        ids = [r[0] for r in con.execute("SELECT id FROM snapshots WHERE id>=? ORDER BY id", (min(row[0] for row in rows),))]
        prior = dict(zip(ids[1:],ids))
    evs = [dict(sid=r[0], t=r[1], n=r[2], type=r[3], d=r[4],
                persist=(r[3] in ('新增错误','活跃口数下降') and adjacent(keys.get((prior.get(r[0]), r[2], r[3])), r[1]))) for r in rows]
    obj = dict(generated=datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
               count=len(evs), events=evs)
    atomic_json(os.path.join(DATA, 'events.json'), obj)
    return obj

# ---------- 文件工具 ----------
def migrate_flat():
    moved = 0
    try:
        flats = [f for f in os.listdir(HIST) if re.fullmatch(r'snap-\d{8}-\d{6}\.json', f)]
    except FileNotFoundError:
        return 0
    for f in flats:
        day = f[5:13]
        d = os.path.join(HIST, day)
        os.makedirs(d, exist_ok=True)
        os.replace(os.path.join(HIST, f), os.path.join(d, f))
        moved += 1
    return moved

def backfill(con):
    """DB 为空而历史文件存在时，把既有 JSON 按时间序导入数据库。"""
    n = con.execute('SELECT COUNT(*) FROM snapshots').fetchone()[0]
    if n:
        return 0
    files = []
    for d in day_dirs():
        for f in os.listdir(os.path.join(HIST, d)):
            if f.endswith('.json'):
                files.append('history/%s/%s' % (d, f))
    loaded = []
    for rel in files:
        try:
            with open(os.path.join(DATA,rel),encoding='utf-8') as fh:
                snap=json.load(fh)
        except Exception:
            continue
        loaded.append((snap.get('ts') or '', rel, snap))
    loaded.sort(key=lambda x: x[0])   # 按快照时间排序，文件名排序在新旧命名混排时会错
    count = 0
    for ts, rel, snap in loaded:
        sid, inserted = db_insert_snapshot(con, snap, rel)
        if inserted:
            pm, _ = db_prev_metrics(con, sid)
            db_events(con, sid, snap['ts'], snap['devices'], pm)
            count += 1
    con.commit()
    return count

def logline(s):
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > LOG_MAX:
            with open(LOG, encoding='utf-8', errors='replace') as fh:
                tail = fh.readlines()[-1000:]
            with open(LOG, 'w', encoding='utf-8') as fh:
                fh.writelines(tail)
        with open(LOG, 'a', encoding='utf-8') as fh:
            fh.write(s + '\n')
    except Exception:
        pass

# ---------- 主流程 ----------
def main():
    if not COMMUNITY:
        raise SystemExit('未配置本机 SNMP 只读凭据')
    lockfh = open(LOCK, 'w')
    try:
        fcntl.flock(lockfh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print('BUSY: 上一次巡检尚未结束，跳过本轮')
        return
    try:
        with open(TARGETS,encoding='utf-8') as fh:
            devs=json.load(fh)
        if len({d['n'] for d in devs})!=len(devs):
            raise ValueError("基础巡检要求唯一设备显示名")
        t0 = time.time()
        res = [None] * len(devs)
        with ThreadPoolExecutor(12) as ex:
            futs = {ex.submit(poll, d): i for i, d in enumerate(devs)}
            for f, i in futs.items():
                try: res[i] = f.result()
                except Exception:
                    res[i] = unavailable(devs[i])
        online = sum(1 for r in res if r['on'])
        now = datetime.datetime.now().astimezone()
        snap = dict(ts=now.isoformat(timespec='seconds'),
                    elapsed=round(time.time() - t0, 1),
                    counts=dict(total=len(res), online=online, offline=len(res) - online, partial=sum(r["quality"]=="partial" for r in res),
                                ports=sum(r['ports'] or 0 for r in res),
                                port_up=sum(r['port_up'] or 0 for r in res),
                                err_in=sum(r['err_in'] or 0 for r in res),
                                err_out=sum(r['err_out'] or 0 for r in res)),
                    devices=res)
        day = now.strftime('%Y%m%d')
        ddir = os.path.join(HIST, day)
        os.makedirs(ddir, exist_ok=True)
        rel = 'history/%s/snap-%s.json' % (day, now.strftime('%H%M%S'))
        atomic_json(os.path.join(DATA, rel), snap)
        atomic_json(os.path.join(DATA, 'latest.json'), snap)

        migrated = migrate_flat()
        con = db_open()
        backfilled = backfill(con)
        con.commit()

        with con:
            sid, inserted = db_insert_snapshot(con, snap, rel)
            ev_rows = []
            if inserted:
                prev, prev_ts = db_prev_metrics(con, sid)
                ev_rows = db_events(con, sid, snap['ts'], res, prev)
        kept, deleted = db_retention(con)
        con.commit()
        idx = export_index(con)
        roll = export_rollup(con)
        evx = export_events(con)
        con.close()

        # 健康度：连续低在线或不可达时置 ok=0（页面横幅 + 可选 webhook）
        ok = 1
        reason = ''
        if online < int(os.environ.get('ALERT_ONLINE_MIN', '80')):
            ok = 0
            reason = '在线设备 %d 低于阈值' % online
        prev_fail = 0
        try:
            with open(os.path.join(DATA,'health.json'),encoding='utf-8') as fh:
                prev_fail=json.load(fh).get('fail',0)
        except Exception:
            pass
        fail = 0 if ok else prev_fail + 1
        atomic_json(os.path.join(DATA, 'health.json'), dict(
            ts=snap['ts'], ok=ok, reason=reason, fail=fail, online=online, total=len(res)))
        if not ok:
            logline('ALERT %s (连续第 %d 轮)' % (reason, fail))
            hook = os.environ.get('ALERT_WEBHOOK')
            if hook:
                try:
                    import urllib.request
                    req = urllib.request.Request(hook, data=json.dumps(
                        dict(text='巡检告警: %s (连续第 %d 轮)' % (reason, fail))).encode(),
                        headers={'Content-Type': 'application/json'})
                    urllib.request.urlopen(req, timeout=5)
                except Exception:
                    pass

        out = json.dumps(dict(snap=rel, ts=snap['ts'], counts=snap['counts'],
                              kept=kept, days=len(roll['days']), events=len(ev_rows),
                              migrated=migrated, backfilled=backfilled, pruned=deleted,
                              db=round(os.path.getsize(DB) / 1048576, 1)), ensure_ascii=False)
        print(out)
        logline(out)
        if ev_rows:
            line = 'EVENTS ' + '; '.join('%s:%s %s' % (r[2], r[3], r[4]) for r in ev_rows[:40])
            print(line)
            logline(line)
    finally:
        lockfh.close()

if __name__ == '__main__':
    main()
