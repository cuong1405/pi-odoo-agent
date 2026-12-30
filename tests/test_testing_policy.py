"""Offline tests of full verification reuse."""

import json
import tempfile
import unittest
from pathlib import Path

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

    def test_changed_inputs_and_failed_runs_never_publish_evidence(self):
        with self.assertRaisesRegex(ValueError, 'inputs changed'), self.verify():
            self.source.write_text('amount = 3')
        with self.assertRaisesRegex(ValueError, 'failure'), self.verify():
            raise ValueError('failure')
        self.assertFalse((self.root / 'verification.json').exists())
