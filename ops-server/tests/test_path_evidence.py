"""No transport. Use synthetic Q-BRIDGE and BRIDGE column results only."""
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'relations'))
import path_evidence as paths
from snmp_read import ReadError


def device(*indexes):
    return {'interfaces': {'rows': [dict(index=str(i), name='GE'+str(i)) for i in indexes]}}


class Columns:
    def __init__(self):
        self.calls = []
        self.deadline = None
        self.rows = {
            '1.3.6.1.2.1.17.1.4.1.2': {(1,):101, (8,):102, (9,):103},
            '1.3.6.1.2.1.17.7.1.4.5.1.1': {(1,):30, (8,):20, (9,):10},
            '1.3.6.1.2.1.17.7.1.4.2.1.4': {
                (0,10):b'\x80\x80', (0,11):b'\x80\x00', (0,12):b'\x80\x00', (0,20):b'\x81\x00'},
            '1.3.6.1.2.1.17.7.1.4.2.1.5': {
                (0,10):b'\x00\x80', (0,11):b'\x00\x00', (0,12):b'\x00\x00', (0,20):b'\x01\x00'},
            '1.3.6.1.2.1.17.2.15.1.3': {(1,):5, (8,):2, (9,):4},
            '1.3.6.1.2.1.17.2.15.1.11': {(1,):200000, (8,):20, (9,):300},
            '1.3.6.1.2.1.17.2.5': {(0,):bytes.fromhex('8000001122334455')},
            '1.3.6.1.2.1.17.2.6': {(0,):200000},
            '1.3.6.1.2.1.17.2.7': {(0,):1},
        }
        self.flags = {}

    def column(self, oid, limit, repetitions):
        self.calls.append((oid,limit,repetitions))
        data = self.rows.get(oid,{})
        if isinstance(data,Exception):
            raise data
        flag = 'empty-or-unsupported' if not data else 'limited' if len(data)>=limit else 'complete'
        return data,self.flags.get(oid,flag)


class PathEvidence(unittest.TestCase):
    def setUp(self):
        self.reader = Columns()
        self.device = device(101,102,103)

    def collect(self):
        result = paths.collect(self.reader,self.device)
        json.dumps(result, allow_nan=False)
        return result

    def test_bridge_positions_are_msb_first_and_independent_of_ifindex_and_pvid(self):
        data = self.collect()
        self.assertEqual(data['status'],'complete')
        self.assertEqual((data['vlans'],data['vlanCount']),('10-12,20',4))
        first,eighth,ninth = data['ports']
        self.assertEqual((first['index'],first['name'],first['bridgePort']),('101','GE101',1))
        self.assertEqual((first['egress'],first['untagged'],first['pvid']),('10-12,20','',30))
        self.assertTrue(first['untaggedComplete'])
        self.assertEqual((eighth['egress'],eighth['untagged']),('20','20'))
        self.assertEqual((ninth['egress'],ninth['untagged']),('10','10'))
        self.assertEqual([p['stp'] for p in data['ports']],['forwarding','blocking','learning'])
        self.assertEqual(first['stpCost'],200000)
        self.assertEqual(data['stpScope'],'base')
        self.assertEqual(data['rootId'],'8000.00:11:22:33:44:55')
        self.assertEqual((data['rootPort'],data['rootIndex'],data['rootCost']),(1,'101',200000))
        self.assertEqual(len(self.reader.calls),9)
        self.assertIn((paths.ROOT_PORT,1,1),self.reader.calls)

    def test_unsupported_and_partial_are_not_negative_membership(self):
        self.reader.rows[paths.UNTAGGED] = {}
        self.reader.rows[paths.EGRESS] = {(0,20):b'\x80\x00'}
        self.reader.flags[paths.EGRESS] = 'partial'
        self.reader.rows[paths.PVID] = ReadError('timeout')
        data = self.collect()
        first,eighth,_ = data['ports']
        self.assertEqual(data['status'],'partial')
        self.assertEqual(data['quality']['untagged'],'empty-or-unsupported')
        self.assertIsNone(first['pvid'])
        self.assertIsNone(first['untagged'])
        self.assertEqual(first['egress'],'20')
        self.assertIsNone(eighth['egress'])
        self.assertFalse(first['egressComplete'])
        self.assertFalse(eighth['untaggedComplete'])

    def test_short_bitmap_does_not_exclude_high_ports(self):
        self.reader.rows[paths.EGRESS][0,11] = b'\x80'
        data = self.collect()
        self.assertEqual(data['quality']['egress'],'partial')
        self.assertTrue(data['ports'][0]['egressComplete'])
        self.assertEqual(data['ports'][2]['egress'],'10')
        self.assertFalse(data['ports'][2]['egressComplete'])

    def test_disagreeing_time_filters_and_mutually_impossible_flags_are_not_merged(self):
        self.reader.rows[paths.EGRESS][99,10] = b'\x01\x80'
        self.reader.rows[paths.UNTAGGED][0,12] = b'\x01\x00'
        self.reader.rows[paths.EGRESS][0,4095] = b'\xff\xff'
        self.reader.rows[paths.EGRESS][0,4200] = b'\xff\xff'
        first,eighth,_ = self.collect()['ports']
        self.assertEqual(first['egress'],'11-12,20')
        self.assertFalse(first['egressComplete'])
        self.assertEqual(eighth['untagged'],'20')
        self.assertFalse(eighth['untaggedComplete'])

    def test_unknown_enum_cost_saturation_and_scalar_validation(self):
        self.reader.rows[paths.STP_COST32] = {}
        self.reader.rows['1.3.6.1.2.1.17.2.15.1.5'] = {(1,):19,(8,):65535,(9,):0}
        self.reader.rows[paths.STP_STATE] = {(1,):7,(8,):True,(9,):3}
        self.reader.rows[paths.ROOT_COST] = {(0,):0}
        self.reader.rows[paths.ROOT_PORT] = {(0,):0}
        self.reader.rows[paths.ROOT_ID] = {(1,):bytes.fromhex('8000001122334455')}
        data = self.collect()
        self.assertEqual([p['stpCost'] for p in data['ports']],[19,None,None])
        self.assertEqual([p['stp'] for p in data['ports']],[None,None,'listening'])
        self.assertIsNone(data['rootId'])
        self.assertEqual((data['rootPort'],data['rootIndex'],data['rootCost']),(0,None,0))
        self.assertEqual(data['quality']['stp'],'partial')

    def test_nonunique_mapping_or_missing_interface_never_uses_index_as_bridge_port(self):
        self.device = device(1,8,9,101,102,102)
        self.reader.rows[paths.BR_PORT_IF][2,] = 101
        data = self.collect()
        self.assertEqual(data['ports'],[])
        self.assertIsNone(data['rootIndex'])
        self.assertIsNone(data['vlanCount'])
        self.assertEqual(data['quality']['bridge'],'partial')
        self.assertNotIn(paths.EGRESS,[call[0] for call in self.reader.calls])

    def test_full_standard_vlan_space_and_sparse_port_numbers(self):
        self.device = device(5001)
        self.reader.rows[paths.BR_PORT_IF] = {(1025,):5001}
        self.reader.rows[paths.EGRESS] = {(0,v):bytes(128)+b'\x80' for v in range(1,4095)}
        self.reader.rows[paths.UNTAGGED] = {(0,v):bytes(129) for v in range(1,4095)}
        data = self.collect()
        self.assertEqual((data['vlans'],data['vlanCount']),('1-4094',4094))
        self.assertEqual(data['ports'][0]['egress'],'1-4094')
        self.assertEqual(data['ports'][0]['untagged'],'')
        self.assertLess(len(json.dumps(data)),1000)

    def test_adjacent_bitmap_runs_merge_only_where_the_port_is_present(self):
        # Keep a gap at VLAN 4 even though VLANs 3 and 5 have identical masks.
        self.reader.rows[paths.EGRESS] = {(0,v): mask for v, mask in
            [(1,b'\x80\x00'),(2,b'\x80\x00'),(3,b'\x81\x00'),
             (5,b'\x81\x00'),(6,b'\x81\x00'),(7,b'\x01\x00')]}
        self.reader.rows[paths.UNTAGGED] = {k:bytes(2) for k in self.reader.rows[paths.EGRESS]}
        report = self.collect()
        self.assertEqual((report['vlans'],report['vlanCount']),('1-3,5-7',6))
        self.assertEqual([p['egress'] for p in report['ports']],['1-3,5-6','3,5-7',''])

    def test_nonzero_time_filter_is_only_positive_evidence(self):
        self.reader.rows[paths.EGRESS] = {(90,10):b'\x80\x00'}
        self.reader.rows[paths.UNTAGGED] = {}
        first,eighth,_ = self.collect()['ports']
        self.assertEqual(first['egress'],'10')
        self.assertFalse(first['egressComplete'])
        self.assertIsNone(eighth['egress'])

    def test_no_mapping_or_tree_support_leaves_root_and_vlan_counts_unknown(self):
        self.reader.rows.clear()
        result = self.collect()
        self.assertEqual(result['status'],'empty-or-unsupported')
        self.assertEqual(result['ports'],[])
        for field in ('vlans','vlanCount','rootCost','rootId','rootPort','rootIndex'):
            self.assertIsNone(result[field])

    def test_partial_mapping_cannot_establish_uniqueness_for_exclusions(self):
        self.reader.flags[paths.BR_PORT_IF] = 'limited'
        report = self.collect()
        self.assertEqual(report['status'],'partial')
        self.assertEqual(report['ports'][1]['egress'],'20')
        self.assertFalse(report['ports'][1]['egressComplete'])

    def test_no_network_work_on_retained_inventory_or_exhausted_budget(self):
        self.device['retained'] = True
        self.assertEqual(self.collect()['status'],'deferred')
        self.assertFalse(self.reader.calls)
        self.device['retained'] = False
        self.reader.deadline = 10
        with patch.object(paths.time,'monotonic',side_effect=[8,9]+[10]*10):
            data = self.collect()
        self.assertEqual([r[0] for r in self.reader.calls],[paths.BR_PORT_IF,paths.PVID])
        self.assertEqual(self.reader.deadline,10)
        self.assertEqual(data['quality']['egress'],'deferred')
        self.assertIsNone(data['ports'][0]['stp'])
        self.assertEqual(data['ports'][0]['pvid'],30)
