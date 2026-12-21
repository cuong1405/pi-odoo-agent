"""Offline tests for native Odoo failure output."""

import unittest

from diagnostics import check_log, log_evidence


class TestDiagnostics(unittest.TestCase):
    def failure(self, log):
        with self.assertRaises(ValueError) as error:
            check_log(log, 'test_probe', 'probe')
        return str(error.exception)

    def test_browser_cause_and_chained_timeout(self):
        prefix = '2026-12-19 08:18:26,569 16322 '
        log = (
            prefix + 'ERROR test_probe odoo.addons.probe.tests.ui.browser: ReferenceError: input is not defined\n'
            + prefix + 'INFO test_probe odoo.tests: screenshot saved\n'
            + prefix + 'ERROR test_probe odoo.addons.probe.tests.ui: ERROR: TestUI.test_send\n'
            'Traceback (most recent call last):\n  File "futures.py", line 1, in result\nTimeoutError\n'
            'During handling of the above exception, another exception occurred:\n'
            'Traceback (most recent call last):\n  File "test_ui.py", line 400, in test_send\n'
            '    wait_for_image()\n' + '  File "driver.py", line 9, in wait\n' * 100
            + 'TimeoutError: waiting for image URL\n'
            + prefix + 'INFO test_probe odoo.tests: closing browser'
        )
        message = self.failure(log)
        self.assertIn('ReferenceError: input is not defined', message)
        self.assertIn('ERROR: TestUI.test_send\ntest_ui.py:400  wait_for_image()', message)
        self.assertTrue(message.endswith('TimeoutError: waiting for image URL'))
        self.assertNotIn('driver.py', message)
        self.assertNotIn('closing browser', message)

    def test_distinct_failures_survive_warnings_and_long_diffs(self):
        message = self.failure(
            '1 WARNING test_probe odoo.addons.probe: unrelated warning\n'
            '1 ERROR test_probe odoo.addons.probe.tests: FAIL: TestDelivery.test_status\n'
            'Traceback (most recent call last):\n  File "test.py", line 8, in test_status\n'
            '    self.assertEqual(actual, expected)\nAssertionError: values differ\n'
            + 'context\n' * 500 + '- rejected\n+ unknown\n'
            '1 ERROR test_probe odoo.addons.probe.tests: ERROR: TestDelivery.test_user\n'
            'Traceback (most recent call last):\n  File "test.py", line 18, in test_user\n'
            'AccessError: write denied'
        )
        self.assertIn('FAIL: TestDelivery.test_status', message)
        self.assertIn('AssertionError: values differ', message)
        self.assertIn('- rejected\n+ unknown', message)
        self.assertIn('ERROR: TestDelivery.test_user', message)
        self.assertIn('AccessError: write denied', message)
        self.assertNotIn('unrelated warning', message)

    def test_warning_and_success_rules(self):
        result = "1 INFO test_probe odoo.tests.result: 0 failed, 0 error(s) of 2 tests when loading database 'test_probe'"
        self.assertEqual(check_log(result, 'test_probe', 'probe'), result)
        warning = '1 WARNING test_probe odoo.addons.probe: bad data'
        script = '1 INFO test_probe odoo.modules.migration: module probe: Running upgrade 20.0.2.0 post-fix'
        log = f'{script}\n{warning}\nTraceback (most recent call last):\nValueError: handled\n{result}'
        self.assertEqual(check_log(log, 'test_probe', 'probe'), result)
        self.assertEqual(list(log_evidence(log)), [script, warning])
        self.assertEqual(check_log(warning, 'test_probe', 'probe', tests=False), '')
        self.assertIn('fatal', self.failure(log + '\n1 ERROR test_probe odoo.addons.probe: fatal'))
        self.assertIn('1 failed', self.failure(result.replace('0 failed', '1 failed')))
