"""Integration tests against the reference checkout and private tooling. No database needed."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from check_addon import CHECKOUT, lint_cases
from operations import lifecycle, shell_script, validate
from run_odoo import check_log, hoot_result
from scoped_lint import AddonRegistry, scoped_method

from odoo import models

from odoo.addons.test_lint.tests import test_override_signatures


class OperationTest(unittest.TestCase):
    def test_rejects_cross_scope_and_mismatched_arguments(self):
        for tool, params in [
            ('odoo_db', {'action': 'drop', 'database': 'pouet'}),
            ('odoo_module', {'action': 'install', 'flags': '-u all'}),
            ('odoo_test', {'selector': 'TestA.test_foo,/base'}),
            ('odoo_test', {'selector': 'TestA', 'mode': 'reset'}),
            ('odoo_shell', {'action': 'read', 'model': 'res.partner'}),
            ('odoo_shell', {'action': 'count', 'model': 'res.partner', 'values': {}}),
            ('odoo_data', {'action': 'duplicate', 'model': 'res.partner'}),
            ('odoo_i18n', {'action': 'import', 'file': 'i18n/vi.po'}),
            ('odoo_source', {'action': 'upgrade_code'}),
            ('odoo_server', {'action': 'start', 'port': 65536}),
        ]:
            with self.subTest(tool=tool), self.assertRaises(ValueError):
                validate(tool, params)

    @patch('operations.installed')
    def test_focused_execution_needs_the_requested_test(self, _installed):
        started = ' INFO test_probe odoo.addons.probe.tests.test_loan: Starting TestLoan.test_send ...'
        for text in ('', started.replace('addons.probe', 'addons.other'), started.replace('test_send', 'test_read'),
                     started + '\n: skipped TestLoan.test_send : disabled'):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, 'did not execute'):
                lifecycle(lambda *a, **kw: text, 'probe', 'test_probe', 'run', 'TestLoan.test_send')
        for mode, options in [('run', ()), ('upgrade', ('-u', 'probe')), ('install', ('-i', 'probe', '--without-demo'))]:
            def run(stage, database, *args, tags):
                self.assertEqual((stage, database, args, tags), ('focused', 'test_probe', options, '/probe:TestLoan.test_send'))
                return started

            self.assertIn('1 executed', lifecycle(run, 'probe', 'test_probe', mode, 'TestLoan.test_send'))

    def test_hoot_requires_assertions_and_summarizes_both_browsers(self):
        with self.assertRaises(ValueError):
            hoot_result('[HOOT] Passed 2 tests (0 assertions)')
        text = '[HOOT] Passed 2 tests (4 assertions, total time: 00:00:02)\n[HOOT] Passed 1 test (1 assertion)'
        self.assertEqual(hoot_result(text), 'Hoot 3 tests, 5 assertions')

    def test_shell_treats_fixture_input_as_data(self):
        values = {'name': "O'Connor\nraise RuntimeError()"}
        code = shell_script({'action': 'create', 'model': 'res.partner', 'values': values})
        compile(code, '<odoo shell>', 'exec')
        self.assertIn(repr(values), code)


class AddonScopeTest(unittest.TestCase):
    def test_inherited_model_only_checks_target_declarations(self):
        class Parent:
            _name = 'res.partner'
            _original_module = 'base'

            def send(self, number):
                return number

        class Dependency(Parent):
            __module__ = 'odoo.addons.dependency.models'

            def send(self):
                return False

        class Target(Dependency):
            __module__ = 'odoo.addons.probe.models'

            def send(self, number):
                return number

        class Registered(Target):
            _fields = {
                'owner_id': SimpleNamespace(_modules=('base', 'probe')),
                'other_id': SimpleNamespace(_modules=('dependency',)),
            }

        registry = {'res.partner': Registered}
        case = test_override_signatures.TestLintOverrideSignatures('test_lint_override_signature')
        case.registry = registry
        with patch.dict(models.MetaModel._module_to_models__, probe=[Target], dependency=[Dependency]), \
                patch.object(type(case), 'subTest', unittest.TestCase.subTest):
            scoped = AddonRegistry(registry, 'probe', 'TestIndex')
            self.assertEqual(list(next(scoped.values())._fields), ['owner_id'])
            self.assertIs(scoped['res.partner'], Registered)
            scoped_method(case, 'probe', case.test_lint_override_signature)
            with self.assertRaisesRegex(TypeError, 'missing positional parameters'):
                scoped_method(case, 'dependency', case.test_lint_override_signature)
            self.assertIs(case.registry, registry)

    def test_other_addon_log_messages_do_not_mask_failed_runs(self):
        result = "1 INFO test_probe odoo.tests.result: 0 failed, 0 error(s) of 1 tests when loading database 'test_probe'"
        external = '1 ERROR test_probe odoo.addons.other.models: bad data'
        self.assertEqual(check_log(f'{external}\n{result}', 'test_probe', 'probe'), result)
        for line in (
            external.replace('other', 'probe'), external + ' in probe',
            external + '\nTraceback (most recent call last):', external.replace('ERROR', 'CRITICAL'),
        ):
            with self.subTest(line=line), self.assertRaises(ValueError):
                check_log(f'{line}\n{result}', 'test_probe', 'probe')
        with self.assertRaises(ValueError):
            check_log(f'{external}\n{result.replace("0 failed", "1 failed")}', 'test_probe', 'probe')


class CheckAddonTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.addon = self.root / 'check_fixture'
        self.git('init', '-q')
        self.git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'Base')
        self.base = self.git('rev-parse', 'HEAD').strip()
        for name in ('check_fixture', 'broken_sibling'):
            module = self.root / name
            (module / 'tests').mkdir(parents=True)
            (module / '__manifest__.py').write_text("{'name': 'Fixture', 'license': 'Other proprietary', 'author': 'Fixture'}\n")
            (module / '__init__.py').touch()
            (module / 'tests/__init__.py').touch()
            (module / 'tests/test_example.py').write_text('# A test file must be imported\n')

    def git(self, *args):
        return subprocess.check_output(['git', '-C', self.root, *args], text=True)

    def run_checks(self, *extra):
        script = Path(__file__).resolve().parents[1] / 'extensions/odoo_tools/check_addon.py'
        return subprocess.run(
            [sys.executable, '-B', script, self.addon, '--base', self.base, *extra],
            capture_output=True, text=True, check=False,
        )

    def test_native_test_holes_with_ruff_clean_and_unrelated_broken_addon(self):
        subprocess.run([
            Path(sys.executable).with_name('ruff'), 'check', '--no-cache', '--config', CHECKOUT / 'ruff.toml', self.addon,
        ], check=True)
        failed = self.run_checks()
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn('test_example.py never imported', failed.stderr)
        (self.addon / 'tests/__init__.py').write_text('from . import test_example\n')
        self.git('add', 'check_fixture')
        fixed = self.run_checks()
        self.assertEqual(fixed.returncode, 0, fixed.stderr)
        self.assertIn('static checks passed', fixed.stdout)

    def test_web_format_and_syntax(self):
        (self.addon / 'tests/__init__.py').write_text('from . import test_example\n')
        js = self.addon / 'static/src/example.js'
        js.parent.mkdir(parents=True)
        js.write_text("export const text='hello'\n")
        self.assertIn('prettier/prettier', self.run_checks().stderr)
        js.write_text('export const text = "hello";\n')
        js.with_suffix('.xml').write_text('<templates><broken></templates>')
        self.assertIn('mismatch', self.run_checks().stderr)

    def test_invalid_database_rejected_before_connecting(self):
        for invalid in ['pouet', 'test_fixture,pouet', 'test_fixture -d other']:
            failed = self.run_checks('--config', '/nonexistent', '--database', invalid)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn('a test database', failed.stderr)

    def test_discovery_and_exact_results(self):
        methods = {case.id().split('.')[-2]: stage for stage, case in lint_cases()}
        self.assertEqual(methods['TestTestHoles'], 'static')
        self.assertEqual(methods['TestLintOverrideSignatures'], 'registry')
        self.assertEqual(methods['ManifestNightlyLinter'], 'nonstandard')
        line = "1 INFO test_probe odoo.tests.result: 0 failed, 0 error(s) of 2 tests when loading database 'test_probe'"
        self.assertEqual(check_log(line, 'test_probe', 'probe'), line)
        for text in (
            '', line + '\n' + line, line.replace('of 2', 'of 0'), line.replace('0 failed', '1 failed'),
            line.replace('test_probe', 'test_other'), line.replace('result', 'stats'), line + '\n1 ERROR broken',
            line + '\n1 WARNING test_probe odoo.addons.probe: bad data',
        ):
            with self.subTest(text=text), self.assertRaises(ValueError):
                check_log(text, 'test_probe', 'probe')


if __name__ == '__main__':
    unittest.main()
