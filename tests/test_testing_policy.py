"""Offline tests of native selection reporting and full verification reuse."""

import json
import tempfile
import unittest
from pathlib import Path

from diagnostics import selection_result
from testing_policy import testing_policy as admission


class TestAdmission(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        addon = self.root / 'loan'
        addon.mkdir()
        self.source = addon / 'models.py'
        self.source.write_text('amount = 1')
        task = {'directory': str(self.root), 'base': 'abc', 'addons': [str(addon)]}
        self.scope = {'database': 'test_loan', 'addons': [str(addon)], 'testing': task}
        self.log = self.root / 'native.log'
        self.log.touch()
        self.report = {'checks': [], 'screenshots': [], 'logs': [str(self.log)], 'log': str(self.log)}

    def verify(self):
        return admission(self.scope, 'odoo_verify', {}, self.report)

    def test_legacy_lockout_and_cached_results_do_not_block_native_selectors(self):
        path = self.root / 'verification.json'
        path.write_text(json.dumps({'strikes': 3, 'attempts': {'loan:TestA.test_a': 3}}))
        for selector in ('*', ':TestA,:TestB', '-slow', '/loan', '/loan', 'hoot/loan[@loan/a,@loan/b]'):
            with admission(self.scope, 'odoo_test', {'mode': 'run', 'selector': selector}, {}):
                pass
        self.assertEqual(json.loads(path.read_text())['strikes'], 3)

    def test_sequential_operations_leave_no_lock_files(self):
        with self.verify():
            pass
        with admission(self.scope, 'odoo_module', {'action': 'upgrade'}, {}):
            pass
        self.assertFalse(list(self.root.glob('*.lock')))
        self.assertFalse((self.root / 'verification.json').exists())

    def test_full_report_reuse_requires_valid_logs_and_unchanged_inputs(self):
        with self.verify():
            pass
        with self.assertRaisesRegex(ValueError, 'already passed'), self.verify():
            self.fail('duplicate run')
        self.source.write_text('amount = 2')
        with self.verify():
            pass
        self.log.unlink()
        with self.verify():
            pass

    def test_database_mutation_invalidates_full_report(self):
        with self.verify():
            pass
        with admission(self.scope, 'odoo_test', {'mode': 'upgrade', 'selector': '/loan'}, {}):
            pass
        with self.verify():
            pass

    def test_changed_inputs_and_failed_runs_never_publish_evidence(self):
        with self.assertRaisesRegex(ValueError, 'inputs changed'), self.verify():
            self.source.write_text('amount = 3')
        with self.assertRaisesRegex(ValueError, 'failure'), self.verify():
            raise ValueError('failure')
        self.assertFalse((self.root / 'verification.json').exists())

    def test_native_selection_counts_skips_and_hoot(self):
        result = ' INFO test_loan odoo.tests.result: 0 failed, 0 error(s) of 1 tests'
        with self.assertRaisesRegex(ValueError, 'No tests executed'):
            selection_result(' INFO test_loan odoo.addons.other.tests.case: skipped Case.test_a : disabled\n' + result, '*')
        summary = selection_result(result + '\n[HOOT] Passed 5 tests (8 assertions)', 'hoot/loan')
        self.assertIn('1 executed, 0 skipped, Hoot 5 tests, 8 assertions', summary)


if __name__ == '__main__':
    unittest.main()
