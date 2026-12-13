"""Integration tests against the reference checkout and private tooling. No database needed."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from check_addon import CHECKOUT, lint_cases
from run_odoo import check_log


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
