#!/usr/bin/env python3
"""Daily, owner-only restore sets. The restore command only writes to a new directory."""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tarfile
import tempfile

ROOT = Path('/srv/ops-dashboard')
KEEP = 14


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def online_copy(src, dest):
    source = sqlite3.connect(src.resolve().as_uri()+'?mode=ro', uri=True, timeout=10)
    target = sqlite3.connect(dest)
    try:
        source.backup(target, pages=512)
        if target.execute('pragma quick_check').fetchone() != ('ok',):
            raise ValueError('invalid SQLite copy: '+src.name)
    finally:
        source.close()
        target.close()


def verify(root):
    for dbname, tables in [('data/ops.db', ('snapshots', 'metrics', 'events')),
                           ('relations/metrics-state/metrics.sqlite3', ('ports', 'aps'))]:
        con = sqlite3.connect((root/dbname).resolve().as_uri()+'?mode=ro&immutable=1', uri=True)
        try:
            if con.execute('PRAGMA quick_check').fetchone() != ('ok',):
                raise ValueError('SQLite verification failed')
            for table in tables:
                con.execute('SELECT 1 FROM '+table+' LIMIT 1')
            if 'snapshots' in tables:
                snaps = dict(con.execute('SELECT p,ts FROM snapshots'))
                index = json.loads((root/'data/index.json').read_text())['snapshots']
                if not index or any(snaps.get(s['p']) != s['ts'] for s in index):
                    raise ValueError('index and snapshot database differ')
                for rel in snaps:
                    if not re.fullmatch(r'history/\d{8}/snap-(?:\d{8}-)?\d{6}\.json', rel) or not (root/'data'/rel).is_file():
                        raise ValueError('snapshot missing or unrecognized')
                for item in index[-3:]:
                    if json.loads((root/'data'/item['p']).read_text())['ts'] != item['ts']:
                        raise ValueError('recent snapshot identity mismatch')
        finally:
            con.close()
    for path in ('relations/site/topology-edit.key','relations/site/.snmp-community','collector/targets.json',
                 'relations/site.json','data/latest.json','data/wireless.json','data/telemetry.json','current/dashboard.html'):
        if not (root/path).is_file() or not (root/path).stat().st_size:
            raise ValueError('missing restore dependency: '+path)
    graph = json.loads((root/'topology/current.json').read_text())
    if not graph.get('nodes'):
        raise ValueError('empty topology')
    return {'snapshots':len(snaps),'indexed':len(index),'version':graph['version']}


def restore(archive, destination):
    if destination.exists():
        raise FileExistsError('restore destination must not exist')
    expected = archive.with_suffix('.sha256').read_text().strip()
    if expected != digest(archive):
        raise ValueError('restore set checksum mismatch')
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        staged=Path(tmp)/'restore'
        staged.mkdir(mode=0o700)
        with tarfile.open(archive, mode='r:gz') as tar:
            for item in tar:
                if not item.isfile():
                    raise ValueError('unexpected archive member')
                tar.extract(item,staged,filter='data')
        manifest=json.loads((staged/'manifest.json').read_text())
        for name, value in manifest.items():
            if digest(staged/name)!=value:
                raise ValueError('file verification failed')
        result=verify(staged)
        os.rename(staged,destination)
        return result


def backup(base=ROOT, stamp=None):
    stamp=stamp or datetime.datetime.now().strftime('%Y%m%d')
    folder=base/'backup'
    folder.mkdir(exist_ok=True)
    sets=folder/'sets'
    sets.mkdir(mode=0o700,exist_ok=True)
    sets.chmod(0o700)
    with (sets/'run.lock').open('a') as lock, tempfile.TemporaryDirectory(dir=sets) as tmp:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        stage=Path(tmp)/'stage'
        stage.mkdir(mode=0o700)
        # Never hard-link the mutable source databases or credentials.
        for name in ('data/ops.db','relations/metrics-state/metrics.sqlite3'):
            dest=stage/name
            dest.parent.mkdir(parents=True,exist_ok=True)
            online_copy(base/name,dest)
        for sub in ('data','current','collector','relations','ui-server','topology'):
            for p in (base/sub).rglob('*'):
                if (not p.is_file() or p.is_symlink() or '__pycache__' in p.parts
                    or p.name.endswith(('.db','.db-wal','.db-shm','.sqlite3','.sqlite3-shm','.sqlite3-wal','.lock','.log','.tmp','.pyc'))):
                    continue
                dest=stage/p.relative_to(base)
                dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.copy2(p,dest)
        result=verify(stage)
        files=[p for p in stage.rglob('*') if p.is_file()]
        manifest={str(p.relative_to(stage)):digest(p) for p in files}
        (stage/'manifest.json').write_text(json.dumps(manifest,sort_keys=True))
        tmpfile=Path(tmp)/'archive.tgz'
        with tarfile.open(tmpfile,'w:gz',compresslevel=3) as tar:
            for p in files+[stage/'manifest.json']:
                tar.add(p,arcname=str(p.relative_to(stage)),recursive=False)
        checksum=digest(tmpfile)
        (Path(tmp)/'checksum').write_text(checksum+'\n')
        # Keep the previous same-day set until its replacement is complete.
        target=sets/('dashboard-'+stamp+'-'+checksum[:12]+'.tgz')
        os.replace(tmpfile,target)
        os.replace(Path(tmp)/'checksum',target.with_suffix('.sha256'))
        os.replace(stage/'data/ops.db',folder/('ops-'+stamp+'.db'))
        for key in ('index','rollup','events','health'):
            src=stage/'data'/(key+'.json')
            if src.exists():
                os.replace(src,folder/src.name)
        seen=set()
        for p in sorted(sets.glob('dashboard-*.tgz'),key=lambda f:f.stat().st_mtime_ns,reverse=True):
            day=p.name.split('-')[1]
            if day in seen or len(seen)>=KEEP:
                if re.fullmatch(r'dashboard-\d{8}-[a-f0-9]{12}\.tgz',p.name):
                    p.unlink()
                    p.with_suffix('.sha256').unlink(missing_ok=True)
            else:
                seen.add(day)
        for p in sorted(folder.glob('ops-????????.db'))[:-KEEP]:
            if re.fullmatch(r'ops-\d{8}\.db',p.name):
                p.unlink()
        return dict(result,archive=str(target),bytes=target.stat().st_size)


if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument('--restore',type=Path)
    parser.add_argument('--destination',type=Path)
    args=parser.parse_args()
    if bool(args.restore)!=bool(args.destination):
        parser.error('use both --restore and --destination')
    print(json.dumps(restore(args.restore,args.destination) if args.restore else backup()))
