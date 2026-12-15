#!/usr/bin/env python3
"""Back up root-only observer settings alongside the unprivileged dashboard restore sets."""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
from contextlib import closing
from datetime import datetime
from pathlib import Path

DEST=Path('/var/backups/ops-dashboard')
OBS=Path('/var/lib/ops-observers')


def checksum(p):
    with p.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()


def backup():
    os.umask(0o077)
    DEST.mkdir(mode=0o700,parents=True,exist_ok=True)
    DEST.chmod(0o700)
    with tempfile.TemporaryDirectory(dir=DEST) as tmp:
        stage=Path(tmp)/'config'
        stage.mkdir()
        for key in ('bin','site','state'):
            shutil.copytree(OBS/key,stage/key,ignore=shutil.ignore_patterns(
                '*.sqlite3*','*.lock','__pycache__','*.tmp'),symlinks=True)
        db=OBS/'state/candidate-history.sqlite3'
        if db.is_file():
            with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as source, \
                 closing(sqlite3.connect(stage/'state'/db.name)) as target:
                source.backup(target)
                if target.execute('PRAGMA quick_check').fetchone()!=('ok',):
                    raise ValueError('invalid identity history')
        for folder,pattern in [('/etc/nginx/sites-available','ops-dashboard*'),('/etc/systemd/system','ops-*')]:
            for p in Path(folder).glob(pattern):
                if p.is_file() and not p.is_symlink():
                    dest=stage/p.relative_to('/')
                    dest.parent.mkdir(parents=True,exist_ok=True)
                    shutil.copy2(p,dest)
        import pwd
        owner=pwd.getpwuid(Path('/srv/ops-dashboard/collector/targets.json').stat().st_uid).pw_name
        (stage/'collector.cron').write_bytes(subprocess.check_output(['crontab','-u',owner,'-l']))
        files=[p for p in stage.rglob('*') if p.is_file() and not p.is_symlink()]
        manifest={str(p.relative_to(stage)):checksum(p) for p in files}
        if not {'site/alias.key','site/targets.json','site/credentials.json','collector.cron'}<=manifest.keys():
            raise ValueError('missing site settings')
        (stage/'manifest.json').write_text(json.dumps(manifest,sort_keys=True))
        archive=Path(tmp)/'data.tgz'
        with tarfile.open(archive,'w:gz',compresslevel=3,dereference=True) as out:
            for f in files+[stage/'manifest.json']:
                out.add(f,arcname=str(f.relative_to(stage)),recursive=False)
        with tarfile.open(archive,'r:gz') as src:
            for name,sha in manifest.items():
                if hashlib.file_digest(src.extractfile(name),'sha256').hexdigest()!=sha:
                    raise ValueError('archive verification failed')
        output=DEST/datetime.now().strftime('observers-%Y%m%d.tgz')
        (Path(tmp)/'checksum').write_text(checksum(archive)+'\n')
        os.replace(archive,output)
        os.replace(Path(tmp)/'checksum',output.with_suffix('.sha256'))
        for old in sorted(DEST.glob('observers-????????.tgz'))[:-14]:
            if re.fullmatch(r'observers-\d{8}\.tgz',old.name):
                old.unlink()
                old.with_suffix('.sha256').unlink(missing_ok=True)
        print('verified',len(files),'private files')


if __name__=='__main__':
    backup()
