#!/usr/bin/env python3
"""Publish an explicitly enabled, minimal LAN lookup index without changing provider jobs."""
import argparse
import json
import os
from pathlib import Path
import tempfile
from endpoint_search import build_index


def publish(source, destination):
    data = json.loads(source.read_text(encoding='utf-8'))
    if not isinstance(data.get('items'), dict) or not data.get('generatedAt'):
        raise ValueError('invalid candidate identity map')
    result = build_index(data['items'], data['generatedAt'])
    if data.get('detailPath'):
        result['detailPath']=data['detailPath']
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile('w', dir=destination.parent, encoding='utf-8', delete=False) as file:
        json.dump(result, file, ensure_ascii=False, separators=(',', ':'))
        file.flush()
        os.fchmod(file.fileno(), 0o644)
        path = Path(file.name)
    try:
        if json.loads(source.read_text(encoding='utf-8')).get('generatedAt')!=data['generatedAt']:
            raise ValueError('identity export changed during publication')
        os.replace(path, destination)
    finally:
        path.unlink(missing_ok=True)
    print(json.dumps({'records': len(result['records']), 'sourceAt': result['generatedAt']}))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--input', default='/var/lib/ops-observers/state/candidate-map.json')
    p.add_argument('--output', default='/srv/ops-dashboard/data/relations/endpoint-search.json')
    args = p.parse_args()
    publish(Path(args.input), Path(args.output))
