#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""每日备份：SQLite 在线备份 + 保留最近 14 份。
cron: 7 0 * * * python3 /srv/ops-dashboard/collector/backup.py
"""
import sqlite3, os, datetime, glob, shutil

DATA = '/srv/ops-dashboard/data'
BAK = '/srv/ops-dashboard/backup'
DB = os.path.join(DATA, 'ops.db')
KEEP = 14

def main():
    os.makedirs(BAK, exist_ok=True)
    stamp = datetime.datetime.now().strftime('%Y%m%d')
    dest = os.path.join(BAK, 'ops-%s.db' % stamp)
    tmp = dest + '.tmp'
    src = sqlite3.connect(DB, timeout=30)
    dst = sqlite3.connect(tmp)
    with dst:
        src.backup(dst)
    dst.close(); src.close()
    os.replace(tmp, dest)
    # 同步一份导出层关键文件（index/rollup/events/health）
    for f in ('index.json', 'rollup.json', 'events.json', 'health.json'):
        p = os.path.join(DATA, f)
        if os.path.exists(p):
            shutil.copy2(p, os.path.join(BAK, f))
    olds = sorted(glob.glob(os.path.join(BAK, 'ops-*.db')))
    for o in olds[:-KEEP]:
        os.remove(o)
    print('%s backup ok -> %s (%.1f MB)' % (stamp, dest, os.path.getsize(dest) / 1048576))

if __name__ == '__main__':
    main()
