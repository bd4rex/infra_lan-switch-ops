"""Regression for the portable baseline installation template (Linux collector)."""
import importlib.util
from pathlib import Path
import sys
import unittest


@unittest.skipUnless(sys.platform.startswith("linux"), "the baseline collector uses Linux flock")
class BaselineWalk(unittest.TestCase):
    def test_failed_bulk_advances_with_getnext(self):
        path=Path(__file__).resolve().parents[1]/"collector"/"inspect.py"
        spec=importlib.util.spec_from_file_location("baseline_ops_template",path)
        collector=importlib.util.module_from_spec(spec);spec.loader.exec_module(collector)
        calls=[]
        def ask(ip, oid, bulk=0, timeout=None, advance=False):
            calls.append((bulk,advance))
            if bulk:return None
            if len(calls)==2:return [("1.3.6.1.2",9)]
            return [("1.3.7",0)]
        collector.req=ask
        self.assertEqual(collector.walk("192.0.2.1","1.3.6.1"),[("1.3.6.1.2",9)])
        self.assertEqual(calls,[(25,False),(0,True),(0,True)])
