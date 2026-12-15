"""Offline, synthetic inventories only. No network or site configuration."""
from copy import deepcopy
from datetime import datetime
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'relations'))
import path_policy as policy

NOW = datetime.fromisoformat('2026-12-15T12:00:00+08:00').timestamp()
QUERY = dict(source='192.0.2.12', destination='198.51.100.8', service='portal', protocol='tcp', port=443)


class PathPolicy(unittest.TestCase):
    def setUp(self):
        self.inventory = json.loads((ROOT/'relations/path-policy.example.json').read_text(encoding='utf-8'))
        self.narrow, self.broad = self.inventory['rules']
        self.fact, = self.inventory['confirmations']

    def check(self, **changes):
        return policy.evaluate(self.inventory, dict(QUERY, **changes), NOW)

    def test_sample_is_offline_and_summary_does_not_publish_rules(self):
        original = deepcopy(self.inventory)
        with patch('socket.socket', side_effect=AssertionError('no network')), \
             patch('socket.getaddrinfo', side_effect=AssertionError('no DNS')):
            self.assertEqual(policy.validate(self.inventory), original)
            self.assertEqual(policy.validate_query(QUERY), QUERY)
            result = self.check()
            summary = policy.summarize(self.inventory, NOW)
        self.assertEqual((result['policy'], result['confirmed'], result['conflict']), ('allow','reachable',False))
        self.assertEqual(result['confirmation']['id'], self.fact['id'])
        self.assertEqual(result['evidence'], self.broad['evidence'])
        self.assertEqual(result['observedAt'], self.broad['observedAt'])
        self.assertEqual(result['expiresAt'], self.broad['expiresAt'])
        self.assertEqual((summary['activeRules'], summary['activeConfirmations'], summary['services']), (2,1,['portal']))
        self.assertTrue(summary['configured'] and summary['valid'])
        for private in ('192.0.2.', '198.51.100.', self.broad['id'], self.fact['evidence']):
            self.assertNotIn(private, json.dumps(summary, ensure_ascii=False))
        self.assertEqual(self.inventory, original)

    def test_priority_precedes_prefix_and_file_order(self):
        self.inventory['rules'].reverse()
        result = self.check(source='192.0.2.64', service='PORTAL', protocol='TCP', port='443')
        self.assertEqual((result['policy'], result['ruleId']), ('deny',self.narrow['id']))
        self.assertEqual(self.check(source='192.0.2.63')['policy'], 'allow')
        self.broad['priority'] = 1
        self.assertEqual(self.check(source='192.0.2.64')['policy'], 'allow')

    def test_ranges_direction_and_protocol(self):
        for port in (8443,8444,8445):
            self.assertEqual(self.check(source='192.0.2.65', port=port)['policy'], 'deny')
        for port in (8442,8446):
            self.assertEqual(self.check(source='192.0.2.65', port=port)['policy'], 'unknown')
        self.assertEqual(self.check(destination='198.51.100.9')['policy'], 'unknown')
        self.assertEqual(self.check(destination=QUERY['source'],source=QUERY['destination'])['policy'], 'unknown')
        self.assertEqual(self.check(protocol='udp')['policy'], 'unknown')
        self.broad.update(protocol='udp', ports=[1,65535])
        for port in (1,65535):
            self.assertEqual(self.check(protocol='udp',port=port)['policy'], 'allow')

    def test_v6_and_icmp_without_ports(self):
        self.broad.update(source='2001:db8:1::/48',destination='2001:db8:2::1/128',protocol='icmp')
        del self.broad['ports']
        q = dict(source='2001:db8:1::5',destination='2001:db8:2::1',protocol='icmp')
        self.assertEqual(policy.evaluate(self.inventory,q,NOW)['policy'], 'allow')
        self.assertEqual(policy.evaluate(self.inventory,dict(q,port=80),NOW)['policy'], 'unknown')
        self.assertEqual(policy.evaluate(self.inventory,dict(q,destination=QUERY['destination']),NOW)['policy'], 'unknown')

    def test_tie_or_missing_service_cannot_fall_through(self):
        self.assertEqual(self.check(service='')['policy'], 'allow')
        self.assertEqual(self.check(source='192.0.2.66',service='')['policy'], 'unknown')
        self.assertEqual(self.check(source='192.0.2.66',service='library')['policy'], 'allow')
        self.narrow['priority'] = self.broad['priority']
        tied = self.check(source='192.0.2.66')
        self.assertEqual((tied['policy'], tied['ruleId']), ('unknown',None))
        self.assertIn('同一优先级', tied['reason'])

    def test_time_window_is_half_open_and_precedence_survives_expiry(self):
        self.narrow.update(observedAt='2026-12-15T04:00:00Z',expiresAt='2026-12-15T04:00:01Z')
        q = dict(QUERY,source='192.0.2.66')
        self.assertEqual(policy.evaluate(self.inventory,q,NOW)['policy'], 'deny')
        for now in (NOW-1,NOW+1):
            result = policy.evaluate(self.inventory,q,now)
            self.assertEqual((result['policy'],result['ruleId']), ('unknown',self.narrow['id']))
            self.assertEqual(policy.summarize(self.inventory,now)['activeRules'], 1)

    def test_confirmation_is_independent_and_exact(self):
        self.inventory['rules'].clear()
        result = self.check()
        self.assertEqual((result['policy'], result['confirmed']), ('unknown','reachable'))
        for changed in (dict(port=444),dict(source='192.0.2.13'),dict(destination='198.51.100.9'),
                        dict(service=''),dict(service='library'),dict(protocol='udp')):
            self.assertEqual(self.check(**changed)['confirmed'], 'unknown')
        self.fact['expiresAt']='2026-12-15T12:00:00+08:00'
        self.assertEqual(self.check()['confirmed'], 'unknown')
        self.assertEqual(policy.summarize(self.inventory,NOW)['activeConfirmations'],0)

    def test_conflict_never_overrides_policy_or_selects_an_arbitrary_fact(self):
        self.fact['result'] = 'unreachable'
        self.assertTrue(self.check()['conflict'])
        later = dict(self.fact,id='other',observedAt='2026-12-15T10:00:00+08:00')
        self.inventory['confirmations'].append(later)
        self.assertEqual(self.check()['confirmation']['id'], 'other')
        later['result'] = 'reachable'
        result = self.check()
        self.assertEqual((result['policy'],result['confirmed'],result['confirmation']), ('allow','unknown',None))
        self.assertIn('矛盾',result['confirmationReason'])

    def test_missing_or_invalid_inventory_cannot_grant_a_fallback(self):
        self.assertFalse(policy.summarize(None,NOW)['configured'])
        for bad in (None,{},[],dict(schema=True,rules=[]),dict(schema=1,rules=[],scope='extra'),
                    dict(schema=1,rules=[self.broad,self.broad]),dict(schema=1,rules=[],confirmations=[None])):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    policy.validate(bad)
                self.assertFalse(policy.summarize(bad,NOW)['valid'])
                self.assertEqual(policy.evaluate(bad,QUERY,NOW)['policy'], 'unknown')

    def test_invalid_restrictions_and_timestamps_are_rejected(self):
        for changes in (dict(source='192.0.2.5/24'),dict(destination='198.51.100.8'),dict(priority=True),
                        dict(enabled=False),dict(action='skip'),dict(service=None),dict(protocol='any'),
                        dict(evidence=' '),dict(expiresAt=self.narrow['observedAt']),
                        dict(observedAt='2026-12-12T01:00:00'),dict(expiresAt='2026-12-32T10:00:00Z'),
                        dict(ports=[]),dict(ports=['443-1']),dict(ports=[0]),dict(ports=[65536]),
                        dict(ports=[True]),dict(ports=['443-4-5'])):
            with self.subTest(changes=changes):
                bad = dict(self.inventory,rules=[dict(self.narrow,**changes),self.broad])
                with self.assertRaises(ValueError):
                    policy.validate(bad)
                self.assertEqual(policy.evaluate(bad,QUERY,NOW)['policy'],'unknown')

    def test_incomplete_or_malformed_queries_give_no_verdict(self):
        for changes in (dict(port=True),dict(port=443.0),dict(port=''),dict(port=65536),dict(port='443-444'),
                        dict(protocol=''),dict(source='192.0.2.12/32'),dict(destination='example.test'),
                        dict(destination='fe80::1%eth0'),dict(source=None),dict(service='*'),dict(extra=1)):
            with self.subTest(changes=changes):
                with self.assertRaises(ValueError):
                    policy.validate_query(dict(QUERY,**changes))
                result = self.check(**changes)
                self.assertEqual((result['policy'],result['confirmed']),('unknown','unknown'))
