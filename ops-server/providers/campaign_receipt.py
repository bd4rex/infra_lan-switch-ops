"""A campaign can only be archived from its own immutable export, never the live directory."""
import hashlib
import json
from sample import save, load


def fingerprint(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, ensure_ascii=False,
                                      separators=(',',':')).encode()).hexdigest()


def verify_window(progress, summary, keys=None):
    planned = progress['devices']
    seen = {d['key']:d for d in summary['devices']}
    if (len(seen)!=len(summary['devices']) or set(seen)!=set(planned) or
            sorted(seen)!=sorted(progress['targetKeys'])):
        raise ValueError('campaign enrollment mismatch')
    for k in planned if keys is None else keys:
        if planned[k]['nativeId'] != seen[k]['nativeId']:
            raise ValueError('observation identity changed')
        for name in ('netdisco','librenms'):
            receipt=planned[k]['sources'][name]
            result=seen[k]['sources'][name]
            at=receipt.get('finishedAt') or receipt.get('attemptedAt')
            if (not at or result.get('pollAt')!=at or result.get('pollStatus')!=receipt['status']
                    or (receipt['status']=='ok' and result.get('apiIssue'))):
                raise ValueError('source completion differs from campaign')


def freeze(folder,progress,summary,detail,lookup):
    if progress['state']!='complete' or progress['completed']!=len(progress['targetKeys']):
        raise ValueError('incomplete campaign')
    verify_window(progress,summary)
    bundle=dict(campaign=progress['id'],progressDigest=fingerprint(progress),
                summary=summary,detail=detail,lookup=lookup)
    save(folder/'sealed-export.json',bundle)
    save(folder/'export-receipt.json',dict(id=progress['id'],digest=fingerprint(bundle),
         generatedAt=summary['generatedAt'],detailHash=fingerprint(detail),
         completedAt={k:{p:v.get('finishedAt') for p,v in d['sources'].items()}
                      for k,d in progress['devices'].items()}))


def sealed(folder,progress):
    receipt=load(folder/'export-receipt.json')
    bundle=load(folder/'sealed-export.json')
    if (receipt['id']!=progress['id'] or bundle['campaign']!=progress['id'] or
        receipt['digest']!=fingerprint(bundle) or receipt['detailHash']!=fingerprint(bundle['detail']) or
        bundle['progressDigest']!=fingerprint(progress)):
        raise ValueError('campaign receipt mismatch')
    verify_window(progress,bundle['summary'])
    return bundle['summary'],bundle['detail'],bundle['lookup']
