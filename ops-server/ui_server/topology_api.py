#!/usr/bin/env python3
"""Loopback-only API for an explicitly maintained topology. Never changes network devices."""
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import hashlib
import hmac
import json
import math
import re
from contextlib import closing
import os
import tempfile
import threading
import sqlite3
import time
from urllib.parse import urlparse, parse_qs

import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'relations'))
import ap_health
import quality_view
import position_history
import trends

LOCK = threading.Lock()
ROOT = Path(os.environ.get('OPS_TOPOLOGY_DIR', '/srv/ops-dashboard/topology'))
KEY_FILE = Path(os.environ.get('OPS_TOPOLOGY_KEY', '/srv/ops-dashboard/relations/site/topology-edit.key'))
METRICS_DB = Path(os.environ.get('OPS_METRICS_DB', '/srv/ops-dashboard/relations/metrics-state/metrics.sqlite3'))


DATA = Path(os.environ.get('OPS_DATA_DIR','/srv/ops-dashboard/data'))
FEEDS = ('index','latest','events','health','rollup','telemetry','wireless','relations/other-devices',
         'relations/provider-evidence','relations/endpoint-search','relations/campaign-summary')
_CACHE = {}
_CACHE_LOCK = threading.Lock()


def version(path):
    try:
        st = path.stat()
        return '%x-%x-%x' % (st.st_ino,st.st_mtime_ns,st.st_size)
    except FileNotFoundError:
        return None


def versions():
    result={'data/'+key+'.json':version(DATA/(key+'.json')) for key in FEEDS}
    result['api/topology']=version(ROOT/'current.json')
    result['api/summary']=result['data/telemetry.json']
    result['api/power']=result['api/summary']
    result['api/access']=version(METRICS_DB.parent/'access.json')
    result['api/coverage']=result['api/summary']
    return result


def telemetry(ident=None):
    path=DATA/'telemetry.json'
    with _CACHE_LOCK:
        tag=version(path)
        if not tag:
            raise FileNotFoundError(path)
        if _CACHE.get('version')!=tag:
            data=json.loads(path.read_text(encoding='utf-8'))
            devices={d['id']:d for d in data['devices']}
            summary=[]
            for d in devices.values():
                item={k:v for k,v in d.items() if k not in ('tables','interfaces','power')}
                if d.get('power'):
                    item['poeCount']=len(d['power']['ports'])
                item['summaryOnly']=True
                cols=('index','name','alias','speedMbps','oper','rxBps','txBps','deltaInErrors','deltaOutErrors','seriesKey')
                item['interfaces']={'rows':[{k:p[k] for k in cols if k in p} for p in d.get('interfaces',{}).get('rows',[])]}
                item['tables']={'dot3adAggPortEntry':{'rows':[
                    {'index':r['index'],'values':{'dot3adAggPortAttachedAggID':r['values'].get('dot3adAggPortAttachedAggID')}}
                    for r in d.get('tables',{}).get('dot3adAggPortEntry',{}).get('rows',[])]}}
                summary.append(item)
            _CACHE.update(version=tag,devices=devices,summary=dict(data,devices=summary))
        return _CACHE['summary'] if ident is None else _CACHE['devices'].get(ident)


def controller_temperature(values):
    value=values.get('wlsxSysExtInternalTemparature')
    if not isinstance(value,str):
        return None
    m=re.fullmatch(r'\s*(\d+(?:\.\d+)?)\s+degrees?\s+Celsius(?:\s+\([^()]+\))?\s*',value,re.I)
    if m and 0<float(m[1])<160:
        return float(m[1])
    return None


def coverage():
    """Project counts and quality only, without per-client or serial number data."""
    summary=telemetry()
    result=[]
    for d in summary['devices']:
        row={k:d.get(k) for k in ('name','id','model','role','kind','status','seenAt','retained','coverage')}
        full=telemetry(d['id'])
        if not full or full.get('seenAt')!=row['seenAt']:
            raise ValueError('snapshot changed')
        sections={'interfaces':full.get('interfaces',{}),**full.get('tables',{})}
        tables={}
        for name,table in sections.items():
            counts={}
            for raw in table.get('rows',[]):
                for key,val in raw.get('values',raw).items():
                    if (key not in table.get('quality',{}) or val is None or
                        key in raw.get('unusable',{}) or (isinstance(val,str) and not val.strip())):
                        continue
                    counts[key]=counts.get(key,0)+1
            tables[name]={'status':table.get('status'),'rows':len(table.get('rows',[])),
                          'quality':table.get('quality',{}),'fields':counts}
        row['tables']=tables
        row['alerts']=full.get('alerts',[])
        row['ports']=len(full.get('interfaces',{}).get('rows',[]))
        row['connected']=sum(p.get('oper')==1 for p in full.get('interfaces',{}).get('rows',[]))
        row['optics']=[]
        ports={p['index']:p for p in full.get('interfaces',{}).get('rows',[])}
        for key,rx,tx,factor in [('hh3cTransceiverInfoEntry','hh3cTransceiverCurRXPower','hh3cTransceiverCurTXPower',100),
                                 ('hpicfXcvrInfoEntry','hpicfXcvrRxPower','hpicfXcvrTxPower',1000)]:
            for mod in full.get('tables',{}).get(key,{}).get('rows',[]):
                v=mod['values']
                def power(field):
                    n=v.get(field)
                    return n/factor if type(n) is int and abs(n)<2147483647 and n!=-99999999 and field not in mod.get('unusable',{}) else None
                lo,hi=power('hh3cTransceiverMinRXPower'),power('hh3cTransceiverMaxRXPower')
                valid=lo is not None and hi is not None and lo<hi
                port=ports.get(mod['index'],{})
                row['optics'].append(dict(index=mod['index'],port=port.get('name'),oper=port.get('oper'),rx=power(rx),tx=power(tx),
                    lower=lo if valid else None,upper=hi if valid else None))
        row['unread']=full.get('unread',[])
        row['temperatureCount']=sum(1 for t in sections.values() for sample in t.get('rows',[]) if sample.get('celsius') or
            any(type(v) in (int,float) and 0<v<160 for k,v in sample.get('values',{}).items()
                if k in ('hh3cEntityExtTemperature','hpSystemAirCurrentTemp','wlsxSysExtInternalTemparature')))
        for tbl in full.get('tables',{}).values():
            for sample in tbl['rows']:
                if controller_temperature(sample.get('values',{})) is not None:
                    row['temperatureCount']+=1
        row['memoryCount']=sum(1 for t in sections.values() for sample in t.get('rows',[]) if
            any(type(v) in (int,float) and 0<=v<=100 for k,v in sample.get('values',{}).items()
                if k in ('hh3cEntityExtMemUsage','wlsxSysExtMemoryUsedPercent')))
        for sample in full.get('tables',{}).get('hpLocalMemEntry',{}).get('rows',[]):
            v=sample['values']
            if (v.get('hpLocalMemTotalBytes') or 0)>0 and 0<=v.get('hpLocalMemFreeBytes',-1)<=v['hpLocalMemTotalBytes']:
                row['memoryCount']+=1
        result.append(row)
    return {'generatedAt':summary['generatedAt'],'devices':result}


def query_series(con,kind,device,port,hours):
    con.row_factory=sqlite3.Row
    cutoff=int(time.time())-hours*3600
    if kind=='port':
        sql='SELECT at,rx,tx,errors_in,errors_out,discards_in,discards_out FROM ports WHERE device=? AND port=? AND at>=? ORDER BY at DESC LIMIT 1000'
    else:
        sql='SELECT at,online,clients,rx,tx FROM aps WHERE controller=? AND ap=? AND at>=? ORDER BY at DESC LIMIT 1000'
    def samples(key,label):
        return [dict(r) for r in con.execute(sql,(key,label,cutoff))][::-1]
    response={'hours':hours,'limit':1000}
    if con.execute("SELECT 1 FROM sqlite_master WHERE name='series_labels'").fetchone():
        label=con.execute('SELECT name,label FROM series_labels WHERE kind=? AND device=? AND port=?',(kind,device,port)).fetchone()
        if label:
            old=samples(*label)
            if old:
                # Pre-upgrade identities were not verified. Never draw through that boundary.
                response['legacyPoints']=old
                response['legacyReason']='升级前按名称保存，未核对设备和接口身份，单独留存'
    response['points']=samples(device,port)
    return response


def fast():
    path=METRICS_DB.parent/'fast.json'
    value=json.loads(path.read_text(encoding='utf-8')) if path.is_file() else {'devices':[]}
    hints=ROOT/'learned-links.json'
    value['hints']=json.loads(hints.read_text(encoding='utf-8')) if hints.is_file() else []
    return value


def poe():
    feed=telemetry()
    result=[]
    for item in feed['devices']:
        d=telemetry(item['id'])
        if not d or not d.get('power'):
            continue
        result.append({k:d.get(k) for k in ('name','role','model','id','seriesKey','address','seenAt','retained','status','power')})
    return dict(generatedAt=feed['generatedAt'],devices=result)


def access_feed(summary=False):
    path=METRICS_DB.parent/'access.json'
    if not path.is_file():
        return {'generatedAt':None,'sources':[],'records':[]}
    data=json.loads(path.read_text(encoding='utf-8'))
    if summary or time.time()-position_history.epoch(data.get('generatedAt'))>1200:
        data.pop('records',None)
    return data


def monitor_quality(hours):
    def read_feed(name):
        try:
            return json.loads((DATA/name).read_text(encoding='utf-8'))
        except (OSError,ValueError):
            return {}
    try:devices=telemetry()
    except (OSError,ValueError):devices={}
    try:quick=fast()
    except (OSError,ValueError):quick={}
    from contextlib import ExitStack
    with ExitStack() as stack:
        def connect(path):
            return stack.enter_context(closing(sqlite3.connect(path.resolve().as_uri()+'?mode=ro',uri=True,timeout=2)))
        db=connect(METRICS_DB)
        db.execute('BEGIN')
        baseline=read_feed("index.json")
        return quality_view.summary(db,baseline,devices,quick,read_feed('relations/other-devices.json'),int(time.time()),hours)


def ap_monitor():
    def load(path):
        return json.loads((DATA/path).read_text(encoding='utf-8'))
    snapshot=load('wireless.json')
    try:rel=load('relations/other-devices.json')
    except (OSError, ValueError):rel={}
    try:switches=poe()
    except (OSError, ValueError, KeyError):switches={}
    if not METRICS_DB.is_file():
        return ap_health.summarize(None,snapshot,switches,rel,int(time.time()))
    with closing(sqlite3.connect(METRICS_DB.resolve().as_uri()+'?mode=ro',uri=True,timeout=3)) as db:
        return ap_health.summarize(db,snapshot,switches,rel,int(time.time()))


def trend(params):
    device=params.get('device',[''])[0]
    port=params.get('port',[''])[0]
    kind=params.get('kind',[''])[0]
    if kind not in trends.FIELDS or not all(re.fullmatch('[A-Za-z0-9._-]{1,80}',v) for v in (device,port)):
        raise ValueError()
    hours=max(1,min(24*400,int(params.get('hours',['24'])[0])))
    hourly=params.get('resolution',[''])[0]!='detail' and hours>(48 if kind=='uplink' else 168)
    if not hourly:
        hours=min(2160,hours)
    # Long fine-grained exports use bounded windows. Never silently truncate a range.
    if not hourly and hours> (48 if kind=='uplink' else 168):
        raise ValueError()
    now=int(time.time())
    end=min(now,int(params['end'][0])) if 'end' in params else now
    floor=trends.months_ago(now) if hourly else now-90*trends.DAY
    requested=end-hours*trends.HOUR
    start=max(requested,floor)
    gaps=[]
    with closing(sqlite3.connect(METRICS_DB.resolve().as_uri()+'?mode=ro',uri=True,timeout=3)) as con:
        # Retention may shorten a window, but never move its requested end forward.
        points=trends.query(con,kind,device,port,hours,hourly,end,earliest=floor,gaps=gaps) if start<=end else []
    return dict(points=points,kind=kind,hours=hours,start=start if start<=end else None,end=end,
                clipped=requested<floor,coverageGaps=gaps,resolution='hour' if hourly else 'detail',
                period=3600 if hourly else 30 if kind=='uplink' else 600)


def validate(value):
    if not isinstance(value, dict) or not isinstance(value.get('nodes'), list) or not isinstance(value.get('edges'), list):
        raise ValueError('需要节点与连线数组')
    if len(value['nodes']) > 5000 or len(value['edges']) > 15000:
        raise ValueError('拓扑超出本次保存上限')
    ids = set()
    for node in value['nodes']:
        if not isinstance(node, dict):
            raise ValueError('节点无效')
        ident = node.get('id')
        if not isinstance(ident, str) or not 1 <= len(ident) <= 100 or ident in ids or ident in ('__proto__', 'constructor', 'prototype'):
            raise ValueError('节点标识无效或重复')
        ids.add(ident)
        if 'tier' in node and node['tier'] is not None and (type(node['tier']) is not int or not 0 <= node['tier'] <= 9):
            raise ValueError('节点层级无效')
        for field in ['name', 'sourceName', 'area', 'role', 'address', 'model', 'note']:
            if field in node and (not isinstance(node[field], str) or len(node[field]) > 500):
                raise ValueError('节点文字无效')
        if node.get('icon', '') not in ('', 'router', 'layer3-switch', 'switch', 'wireless-controller', 'access-point'):
            raise ValueError('图标类型无效')
        for field in ['x', 'y']:
            if field in node and (not isinstance(node[field], (int, float)) or not math.isfinite(node[field]) or abs(node[field]) > 100000):
                raise ValueError('节点位置无效')
    edge_ids = set()
    for edge in value['edges']:
        if not isinstance(edge, dict):
            raise ValueError('连线无效')
        if edge.get('a') not in ids or edge.get('b') not in ids or edge['a'] == edge['b']:
            raise ValueError('连线端点无效')
        ident = edge.get('id')
        if not isinstance(ident, str) or not ident or ident in edge_ids or len(ident) > 180:
            raise ValueError('连线标识无效或重复')
        edge_ids.add(ident)
        for field in ['aPort', 'bPort', 'note', 'confidence', 'feature']:
            if field in edge and (not isinstance(edge[field], str) or len(edge[field]) > 500):
                raise ValueError('连线字段无效')
        if edge.get('medium', '') not in ('', 'fiber', 'copper', 'dac', 'aoc', 'wireless', 'virtual'):
            raise ValueError('线路介质无效')
    if not isinstance(value.get('confirmed', False), bool):
        raise ValueError('现场确认标记无效')
    layouts = value.get('layouts', {})
    if not isinstance(layouts, dict) or len(layouts) > 256:
        raise ValueError('视图布局无效')
    clean_layouts = {}
    for view, positions in layouts.items():
        if not isinstance(view, str) or len(view) > 160 or view in ('__proto__', 'constructor', 'prototype') or not isinstance(positions, dict) or len(positions) > 5000:
            raise ValueError('布局视图无效')
        clean_layouts[view] = {}
        for ident, point in positions.items():
            if ident not in ids or not isinstance(point, dict):
                raise ValueError('布局节点无效')
            if any(type(point.get(axis)) not in (int, float) or not math.isfinite(point[axis]) or abs(point[axis]) > 100000 for axis in ('x', 'y')):
                raise ValueError('布局坐标无效')
            clean_layouts[view][ident] = {axis: point[axis] for axis in ('x', 'y')}
    # Explicit projection: browser input cannot introduce file paths or executable options.
    return {
        'schema': 1, 'confirmed': value.get('confirmed', False),
        'nodes': [{k: n[k] for k in ['id', 'name', 'sourceName', 'area', 'role', 'address', 'model', 'note', 'tier', 'x', 'y', 'icon'] if k in n} for n in value['nodes']],
        'edges': [{k: e[k] for k in ['id', 'a', 'b', 'aPort', 'bPort', 'note', 'confidence', 'medium', 'feature'] if k in e} for e in value['edges']],
        'layouts': clean_layouts,
    }


def read_current():
    path = ROOT / 'current.json'
    return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'schema': 1, 'version': 0, 'confirmed': False, 'nodes': [], 'edges': []}


def save(value, expected):
    clean = validate(value)
    with LOCK:
        current = read_current()
        if current['version'] != expected:
            raise FileExistsError('已有其他人更新拓扑，请先重新读取')
        ROOT.mkdir(parents=True, exist_ok=True)
        history = ROOT / 'history'
        history.mkdir(exist_ok=True)
        if current['version']:
            backup = history / ('version-%06d.json' % current['version'])
            if not backup.exists():
                backup.write_text(json.dumps(current, ensure_ascii=False), encoding='utf-8')
        clean.update(version=current['version'] + 1, updatedAt=datetime.now(timezone.utc).isoformat(timespec='seconds'))
        with tempfile.NamedTemporaryFile('w', dir=ROOT, delete=False, encoding='utf-8') as f:
            json.dump(clean, f, ensure_ascii=False, separators=(',', ':'))
            f.flush()
            os.fsync(f.fileno())
            temp = Path(f.name)
        try:
            os.replace(temp, ROOT / 'current.json')
        finally:
            temp.unlink(missing_ok=True)
        return clean


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # Do not log credentials, query strings or request bodies.
        pass

    def reply(self, code, value):
        data = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path!='/api/locations':
            return self.reply(404,{'error':'not found'})
        try:
            expected=KEY_FILE.read_text().strip()
        except OSError:
            return self.reply(503,{'error':'尚未启用历史查阅'})
        supplied=self.headers.get('X-Topology-Key','')
        if not expected or not hmac.compare_digest(expected.encode(),supplied.encode()):
            return self.reply(403,{'error':'请使用维护密钥查阅接入历史'})
        try:
            size=int(self.headers.get('Content-Length','0'))
            if self.headers.get('Content-Type','').split(';')[0]!='application/json' or not 0<size<=512:
                raise ValueError()
            request=json.loads(self.rfile.read(size))
            dbfile=METRICS_DB.parent/'positions.sqlite3'
            with closing(sqlite3.connect(dbfile.resolve().as_uri()+'?mode=ro',uri=True,timeout=3)) as db:
                result=position_history.lookup(db,request['mac'],int(time.time()),request.get('detail') is True)
            return self.reply(200,{'records':result})
        except (ValueError,KeyError,TypeError):
            return self.reply(400,{'error':'请提供完整的终端 MAC'})
        except sqlite3.Error:
            return self.reply(503,{'error':'接入历史尚不可读'})

    def do_GET(self):
        if self.path=='/api/quality' or self.path.startswith('/api/quality?'):
            try:
                hours=int(parse_qs(urlparse(self.path).query).get('hours',['24'])[0])
                if hours not in (2,24,168):raise ValueError()
            except ValueError:
                return self.reply(400,{'error':'只支持 2、24、168 小时'})
            try:
                return self.reply(200,monitor_quality(hours))
            except (sqlite3.Error,OSError,ValueError,KeyError,TypeError):
                return self.reply(503,{'error':'采集质量回执暂不可读'})
        if self.path in ('/api/access','/api/access?summary=1','/api/ap-health'):
            try:
                data=ap_monitor() if self.path=='/api/ap-health' else access_feed('?' in self.path)
                return self.reply(200,data)
            except (OSError,ValueError,KeyError,TypeError,sqlite3.Error):
                return self.reply(503,{'error':'接入观测暂不可用'})
        if self.path in ('/api/fast','/api/power'):
            try:
                return self.reply(200,fast() if self.path=='/api/fast' else poe())
            except (OSError,ValueError,TypeError,KeyError):
                return self.reply(503,{'error':'本轮监测数据未取得'})
        if self.path.startswith('/api/trend?'):
            try:
                return self.reply(200,trend(parse_qs(urlparse(self.path).query)))
            except (TypeError,ValueError,KeyError):
                return self.reply(400,{'error':'历史参数无效'})
            except (OSError,sqlite3.Error):
                return self.reply(503,{'error':'历史暂不可读'})
        if self.path=='/api/versions':
            return self.reply(200,versions())
        if self.path=='/api/coverage':
            try:
                return self.reply(200,coverage())
            except (OSError,ValueError,KeyError,TypeError):
                return self.reply(503,{'error':'详细采集覆盖暂不可用'})
        if self.path=='/api/summary' or self.path.startswith('/api/device?'):
            ident=None if self.path=='/api/summary' else parse_qs(urlparse(self.path).query).get('id',[''])[0]
            try:
                item=telemetry(ident)
            except (OSError,ValueError,KeyError,TypeError):
                return self.reply(503,{'error':'详细采样暂不可用'})
            return self.reply(200,item) if item else self.reply(404,{'error':'未找到设备'})
        if self.path.startswith('/api/series?'):
            params = parse_qs(urlparse(self.path).query)
            device, port = params.get('device', [''])[0], params.get('port', [''])[0]
            kind = params.get('kind', ['port'])[0]
            try:
                hours = min(720, max(1, int(params.get('hours', ['24'])[0])))
            except ValueError:
                return self.reply(400, {'error': '时间范围无效'})
            if len(device) > 180 or len(port) > 180 or kind not in ('port', 'ap'):
                return self.reply(400, {'error': '查询无效'})
            if not METRICS_DB.is_file():
                return self.reply(200, {'points': [], 'hours': hours})
            try:
                with closing(sqlite3.connect(METRICS_DB.resolve().as_uri()+'?mode=ro',uri=True,timeout=3)) as con:
                    return self.reply(200,query_series(con,kind,device,port,hours))
            except sqlite3.Error:
                return self.reply(503, {'error': '历史数据库暂不可读'})
        if self.path != '/api/topology':
            return self.reply(404, {'error': 'not found'})
        self.reply(200, read_current())

    def do_PUT(self):
        if self.path != '/api/topology':
            return self.reply(404, {'error': 'not found'})
        try:
            key = KEY_FILE.read_text().strip()
        except OSError:
            return self.reply(503, {'error': '拓扑维护尚未启用'})
        supplied = self.headers.get('X-Topology-Key', '')
        if not key or not hmac.compare_digest(hashlib.sha256(supplied.encode()).digest(), hashlib.sha256(key.encode()).digest()):
            return self.reply(403, {'error': '维护密钥无效；只读查看仍可使用'})
        if self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
            return self.reply(415, {'error': '需要 JSON 请求'})
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= 2_000_000:
                return self.reply(413, {'error': '请求大小无效'})
            value = json.loads(self.rfile.read(size))
            if not isinstance(value, dict):
                raise ValueError('需要拓扑对象')
            expected = value.get('version')
            if type(expected) is not int:
                raise ValueError('缺少版本号')
            self.reply(200, save(value, expected))
        except FileExistsError as e:
            self.reply(409, {'error': str(e)})
        except (ValueError, TypeError, KeyError) as e:
            self.reply(400, {'error': str(e)})


if __name__ == '__main__':
    os.umask(0o077)
    ThreadingHTTPServer(('127.0.0.1', int(os.environ.get('OPS_TOPOLOGY_PORT', '18763'))), Handler).serve_forever()
