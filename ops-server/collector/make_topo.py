#!/usr/bin/env python3
"""Generate the site-local inventory viewer data and historical layout."""
import argparse
import json
import os
from pathlib import Path
import tempfile


def write(path, text):
    with tempfile.NamedTemporaryFile("w",encoding="utf-8",dir=path.parent,delete=False) as fh:
        tmp=Path(fh.name)
        fh.write(text)
        os.chmod(tmp,0o644)
    try:os.replace(tmp,path)
    finally:tmp.unlink(missing_ok=True)


def build(inventory, data_dir):
    inv=json.loads(inventory.read_text(encoding="utf-8-sig"))
    t=inv["topology"]
    def compact(rows, fields):
        return [dict(n=d["name"],**{field:d.get(field) for field in fields}) for d in rows]
    topo=dict(generated=inv["meta"]["scannedAt"],core=compact(t["core"],["model"]),
              conv=compact(t["conv"],["model"]),wlc=compact(t["wlc"],["model","role"]),
              acc={k:compact(rows,["role","model","vendor"]) for k,rows in t["acc"].items()},
              accParent=t.get("accParent",{}))
    inv["meta"].pop("community",None)
    payload=json.dumps(inv,ensure_ascii=False,separators=(",",":")).replace("<","\\u003c").replace("\u2028","\\u2028").replace("\u2029","\\u2029")
    data_dir.mkdir(parents=True,exist_ok=True)
    write(data_dir/"inventory-source.js","const DATA = "+payload+";\n")
    write(data_dir/"topo.json",json.dumps(topo,ensure_ascii=False,separators=(",",":")))
    print("已生成私有盘点视图、历史拓扑布局")


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--inventory",type=Path,required=True)
    cli.add_argument("--data-dir",type=Path,default=Path("/srv/ops-dashboard/data"))
    args=cli.parse_args()
    build(args.inventory,args.data_dir)
