"""Exercise admission without Odoo, a database or a running Pi session."""

import tempfile
import unittest
from pathlib import Path

from diagnostics import executed
from testing_policy import record_tests
from testing_policy import testing_policy as admission


class TestAdmission(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        addon = self.root / 'loan'
        self.source = addon / 'tests/test_loan.py'
        self.source.parent.mkdir(parents=True)
        self.source.write_text('class TestLoan(Base):\n    def test_a(self): pass\n    def test_b(self): pass\n')
        self.task = {'directory': str(self.root), 'assignment': '1', 'base': 'abc', 'addons': [str(addon)]}
        self.scope = {'database': 'test_loan', 'addons': [str(addon)], 'testing': self.task}
        self.log = self.root / 'native.log'
        self.log.touch()
        self.calls = 0

    def invoke(self, selector='TestLoan.test_a', ran=('TestLoan.test_a',), skipped=(), **params):
        tool = 'odoo_verify'
        tags = '/loan'
        if selector:
            tool = 'odoo_test'
            params['selector'] = selector
            tags = selector if selector.startswith('hoot/') else '/loan:' + selector
        report = {'logs': [str(self.log)], 'log': str(self.log), 'screenshots': []}
        with admission(self.scope, tool, params, report, self.root):
            self.calls += 1
            record_tests(report['_testing'], 'loan', tags, ran, skipped, str(self.log))

    def test_escalation_reload_handoff_and_evidence_reuse(self):
        self.invoke()
        self.source.write_text(self.source.read_text() + '# formatting only\n')
        (self.source.parent / 'README.md').touch()
        with self.assertRaisesRegex(ValueError, '1/3.*native.log'):
            self.invoke(mode='upgrade')
        with self.assertRaisesRegex(ValueError, '2/3.*Whole classes disabled'):
            self.invoke('TestLoan')
        self.invoke('TestLoan.test_b', ['TestLoan.test_b'])
        with self.assertRaisesRegex(ValueError, '3/3.*Testing disabled'):
            self.invoke('TestOther')
        with self.assertRaisesRegex(ValueError, 'Testing disabled'):
            self.invoke(None)
        self.assertEqual(self.calls, 2)
        self.task['assignment'] = 'review'
        with self.assertRaisesRegex(ValueError, '1/3.*test_b'):
            self.invoke('TestLoan.test_b')
        self.invoke(None)

    def test_enumeration_and_mixed_batch(self):
        with self.assertRaisesRegex(ValueError, 'enumerate'):
            self.invoke('TestLoan.test_b,TestLoan.test_a')
        self.invoke()
        with self.assertRaisesRegex(ValueError, 'already passed'):
            self.invoke('TestLoan.test_a,TestLoan.test_other')
        self.assertEqual(self.calls, 1)

    def test_full_covers_methods_and_visual_flag_is_no_bypass(self):
        self.invoke(None)
        with self.assertRaisesRegex(ValueError, 'Full verification'):
            self.invoke(None, visual=True)
        with self.assertRaisesRegex(ValueError, 'test_a already passed'):
            self.invoke()
        self.source.write_text(self.source.read_text().replace('pass', 'self.assertTrue(1)'))
        self.invoke()
        with self.assertRaisesRegex(ValueError, '1/3'):
            self.invoke()

    def test_failure_skip_and_missing_logs(self):
        with (
            self.assertRaisesRegex(ValueError, 'native failure'),
            admission(self.scope, 'odoo_test', {'selector': 'TestLoan'}, {}, self.root),
        ):
            raise ValueError('native failure')
        self.invoke(None, skipped=['TestLoan.test_b'])
        self.invoke('TestLoan.test_b', ['TestLoan.test_b'])
        with self.assertRaisesRegex(ValueError, 'completed with skips'):
            self.invoke(None)
        self.log.unlink()
        self.invoke(None)

    def test_hoot_overlap_and_database_mutation(self):
        self.invoke('hoot/loan[@loan/a,@loan/b]')
        with self.assertRaisesRegex(ValueError, '@loan/b already passed'):
            self.invoke('hoot/loan[@loan/b]')
        with admission(self.scope, 'odoo_module', {'action': 'upgrade'}, {}, self.root):
            pass
        self.invoke('hoot/loan[@loan/b]')

    def test_contention_and_mid_run_edits_never_publish_evidence(self):
        with (
            self.assertRaisesRegex(ValueError, 'inputs changed'),
            admission(self.scope, 'odoo_test', {'selector': 'TestLoan'}, {}, self.root),
        ):
            with self.assertRaisesRegex(ValueError, 'busy'):
                self.invoke()
            (self.source.parent.parent / 'models.py').touch()
        self.invoke()

    def test_one_assertion_change_preserves_sibling_evidence(self):
        self.invoke('TestLoan', ['TestLoan.test_a', 'TestLoan.test_b'])
        self.source.write_text(self.source.read_text().replace('pass', 'self.assertTrue(1)', 1))
        with self.assertRaisesRegex(ValueError, 'test_b already passed'):
            self.invoke('TestLoan')
        self.invoke()
        (self.source.parent / 'common.py').write_text('shared = 1')
        self.invoke('TestLoan')

    def test_native_skips_and_matching_class_names_in_two_addons(self):
        second = self.root / 'other'
        second.mkdir()
        self.task['addons'].append(str(second))
        self.scope['addons'] = [str(self.root / 'loan')]
        text = (
            ' INFO test_loan odoo.addons.loan.tests.test_loan: Starting TestLoan.test_a ...\n'
            ' INFO test_loan odoo.addons.loan.tests.test_loan: Starting TestLoan.test_b ...\n'
            ' INFO test_loan odoo.addons.loan.tests.test_loan: skipped TestLoan.test_b : no browser\n'
            ' INFO test_loan odoo.addons.other.tests.test_loan: Starting TestLoan.test_b ...\n'
        )
        self.invoke('TestLoan', *executed(text, 'loan'))
        self.invoke('TestLoan.test_b', ['TestLoan.test_b'])
        with self.assertRaisesRegex(ValueError, 'loan:TestLoan.test_a already passed'):
            self.invoke()
        self.scope['addons'] = [str(second)]
        self.invoke()

    def test_unmanaged_calls_do_not_require_state(self):
        with admission({}, 'odoo_test', {}, {}, self.root):
            pass
        self.assertFalse((self.root / 'verification.json').exists())


if __name__ == '__main__':
    unittest.main()
