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
import time

ROOT = Path('/srv/ops-dashboard')
KEEP = 14
SNAPSHOT_ATTEMPTS = 3
METRICS_STATE = Path('relations/metrics-state')


class SnapshotMismatch(ValueError):
    """A baseline export changed during the copy or disagrees with its database."""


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


def verify_snapshots(con, data):
    # The collector exports a chronological suffix of snapshots in insertion
    # order. Its INTEGER PRIMARY KEY id aliases rowid, including in old sets.
    snaps = con.execute('SELECT p,ts FROM snapshots ORDER BY rowid').fetchall()
    index = json.loads((data/'index.json').read_text(encoding='utf-8'))['snapshots']
    if not index or [(s['p'],s['ts']) for s in index] != snaps[-len(index):]:
        raise SnapshotMismatch('index and snapshot database differ')
    for rel,_ in snaps:
        if not re.fullmatch(r'history/\d{8}/snap-(?:\d{8}-)?\d{6}\.json', rel) or not (data/rel).is_file():
            raise SnapshotMismatch('snapshot missing or unrecognized')
    latest = json.loads((data/'latest.json').read_text(encoding='utf-8'))
    for item in index[-3:]:
        snapshot = json.loads((data/item['p']).read_text(encoding='utf-8'))
        if snapshot.get('ts') != item['ts']:
            raise SnapshotMismatch('recent snapshot identity mismatch')
        if item['p']==index[-1]['p'] and latest!=snapshot:
            raise SnapshotMismatch('latest export and most recent snapshot differ')
    return len(snaps),len(index)


def verify(root, data=None):
    data = data or root/'data'
    for dbpath, tables in [(data/'ops.db', ('snapshots', 'metrics', 'events')),
                           (root/METRICS_STATE/'metrics.sqlite3', ('ports', 'aps'))]:
        con = sqlite3.connect(dbpath.resolve().as_uri()+'?mode=ro&immutable=1', uri=True)
        try:
            if con.execute('PRAGMA quick_check').fetchone() != ('ok',):
                raise ValueError('SQLite verification failed')
            for table in tables:
                con.execute('SELECT 1 FROM '+table+' LIMIT 1')
            if 'snapshots' in tables:
                snaps,indexed = verify_snapshots(con,data)
        finally:
            con.close()
    for path in (root/'relations/site/topology-edit.key',root/'relations/site/.snmp-community',root/'collector/targets.json',
                 root/'relations/site.json',data/'wireless.json',data/'telemetry.json',root/'current/dashboard.html'):
        if not path.is_file() or not path.stat().st_size:
            raise ValueError('missing restore dependency: '+str(path))
    graph = json.loads((root/'topology/current.json').read_text(encoding='utf-8'))
    if not graph.get('nodes'):
        raise ValueError('empty topology')
    return {'snapshots':snaps,'indexed':indexed,'version':graph['version']}


def private_state(rel):
    # The location database uses rollback journals. Also omit transient files
    # from atomic publication of the short-lived access cache.
    return rel.parent==METRICS_STATE and rel.name.startswith(('positions.sqlite3','access.json','tmp'))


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
        # An older archive might have caught a live rollback journal. Check
        # its original digest first, then omit it from the restored set.
        removed = False
        for p in (staged/METRICS_STATE).glob('*'):
            rel = p.relative_to(staged)
            if p.is_file() and private_state(rel):
                p.unlink()
                manifest.pop(str(rel),None)
                manifest.pop(rel.as_posix(),None)
                removed = True
        if removed:
            (staged/'manifest.json').write_text(json.dumps(manifest,sort_keys=True))
        result=verify(staged)
        os.rename(staged,destination)
        return result


def copy_files(base, stage, sub):
    for p in (base/sub).rglob('*'):
        rel=p.relative_to(base)
        if (not p.is_file() or p.is_symlink() or '__pycache__' in rel.parts or private_state(rel)
                or re.search(r'\.(?:db|sqlite3)(?:$|-)',p.name)
                or p.name.endswith(('.lock','.log','.tmp','.pyc'))):
            continue
        dest=stage/rel
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(p,dest)


def stage_data(base, stage):
    # inspect.py publishes latest.json, commits ops.db and then publishes the
    # index. Retry just this tree, without blocking collection or re-copying
    # the much larger metrics database. Each attempt starts in a clean tree.
    for attempt in range(SNAPSHOT_ATTEMPTS):
        with tempfile.TemporaryDirectory(dir=stage.parent) as tmp:
            data=Path(tmp)/'data'
            data.mkdir(mode=0o700)
            try:
                online_copy(base/'data/ops.db',data/'ops.db')
                copy_files(base,Path(tmp),'data')
                result=verify(stage,data)
            except (SnapshotMismatch, FileNotFoundError):
                if attempt+1 == SNAPSHOT_ATTEMPTS:
                    raise
            else:
                os.rename(data,stage/'data')
                return result
        time.sleep(1)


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
        db=METRICS_STATE/'metrics.sqlite3'
        (stage/db).parent.mkdir(parents=True,exist_ok=True)
        online_copy(base/db,stage/db)
        for sub in ('current','collector','relations','ui-server','topology'):
            copy_files(base,stage,sub)
        result=stage_data(base,stage)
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
