"""Integration tests against the reference checkout and private tooling. No database needed."""

import ast
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from check_addon import BUILD, CHECKOUT, lint_cases
from operations import ACTIONS, lifecycle, lifecycle_checks, shell_script, validate
from previews import javascript, source, upgrade_scripts
from run_odoo import check_log, hoot_result
from scoped_lint import AddonRegistry, scoped_method

from odoo import models

from odoo.addons.test_lint.tests import test_override_signatures


class CheckoutCoverageTest(unittest.TestCase):
    """Flag new Community entry points for classification without running them at Pi startup."""

    def test_commands_and_subcommands(self):
        commands = set()
        subcommands = {}
        for pattern in ('odoo/cli/*.py', 'odoo/addons/*/cli/*.py', 'addons/*/cli/*.py'):
            for path in CHECKOUT.glob(pattern):
                tree = ast.parse(path.read_bytes())
                if not any(isinstance(cls, ast.ClassDef) and any(ast.unparse(base) == 'Command' for base in cls.bases)
                           for cls in tree.body):
                    continue
                commands.add(path.stem)
                names = {call.args[0].value for call in ast.walk(tree) if isinstance(call, ast.Call)
                         and isinstance(call.func, ast.Attribute) and call.func.attr == 'add_parser'}
                if names:
                    subcommands[path.stem] = names
        # start is served by the explicitly scoped server. Help is provided inline.
        excluded = {'deploy', 'genproxytoken', 'obfuscate', 'help'}
        self.assertEqual(commands, {
            'cloc', 'db', 'duplicate', 'i18n', 'module', 'neutralize', 'populate',
            'scaffold', 'server', 'shell', 'start', 'upgrade_code',
        } | excluded)
        for name in commands - excluded:
            self.assertIn('odoo_server' if name == 'start' else f'odoo_{name}', ACTIONS)
        self.assertEqual(subcommands, {
            'db': set(ACTIONS['odoo_db']) | {'duplicate', 'rename'},
            'module': {'install', 'upgrade', 'list', 'uninstall', 'force-demo'},
            'i18n': set(ACTIONS['odoo_i18n']),
        })
        self.assertLessEqual(subcommands['module'], ACTIONS['odoo_module'].keys() | ACTIONS['odoo_lifecycle'].keys())

    def test_executable_scripts_and_web_tasks(self):
        scripts = set()
        for root, dirs, files in os.walk(CHECKOUT):
            dirs[:] = [d for d in dirs if not d.startswith('.') and d not in ('node_modules', '__pycache__')]
            for name in files:
                path = Path(root) / name
                if not os.access(path, os.X_OK) or path.is_symlink():
                    continue
                with path.open('rb') as stream:
                    if stream.read(2) == b'#!':
                        scripts.add(path.relative_to(CHECKOUT).as_posix())
        # Exclude packaging, OS setup, IoT images and host sandbox launchers.
        scripts = {s for s in scripts if not s.startswith(('setup/', 'debian/'))}
        self.assertEqual(scripts, {
            'odoo-bin', 'odoo/cli/upgrade_code.py', 'odoo/tests/test_module_operations.py',
            'addons/mail/static/scripts/odoo-mailgate.py', 'addons/populate/scripts/plot_distributions.py',
            'addons/web/tooling/enable.sh', 'addons/web/tooling/refresh.sh', 'addons/web/tooling/hooks/pre-commit',
            # Upstream maintenance, repository cleanup and library self-tests.
            'addons/web/tooling/icons/generate_icons.py', 'addons/web/tooling/disable.sh', 'addons/web/tooling/reload.sh',
            'doc/cla/stats.py', 'odoo/tools/appdirs.py', 'odoo/tools/which.py',
        })
        package = json.loads((CHECKOUT / 'addons/web/tooling/_package.json').read_bytes())
        self.assertEqual(set(package['scripts']), set(ACTIONS['odoo_js']) | {'lint-web'})


class OperationTest(unittest.TestCase):
    def test_rejects_cross_scope_and_mismatched_arguments(self):
        for tool, params in [
            ('odoo_db', {'action': 'drop', 'database': 'pouet'}),
            ('odoo_module', {'action': 'install', 'flags': '-u all'}),
            ('odoo_test', {'selector': 'TestA.test_foo,/base'}),
            ('odoo_test', {'selector': 'TestA', 'mode': 'reset'}),
            ('odoo_shell', {'action': 'read', 'model': 'res.partner'}),
            ('odoo_shell', {'action': 'count', 'model': 'res.partner', 'values': {}}),
            ('odoo_shell', {'code': '  '}),
            ('odoo_shell', {'code': 'print(env)', 'database': 'test_other'}),
            ('odoo_mailgate', {'message': 'test', 'host': 'example.invalid', 'port': 8080}),
            ('odoo_shell', {'action': 'create', 'model': 'res.partner', 'values': {'name': 'A'}, 'code': 'pass'}),
            ('odoo_lifecycle', {'action': 'standalone', 'module': 'all'}),
            ('odoo_db', {'action': 'load'}),
            ('odoo_js', {'action': 'format-staged', 'base': 'HEAD', 'script': 'other'}),
            ('odoo_scaffold', {'template': '../other'}),
            ('odoo_duplicate', {'model': 'res.partner'}),
            ('odoo_i18n', {'action': 'import', 'file': 'i18n/vi.po'}),
            ('odoo_upgrade_code', {}),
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

    def test_shell_treats_user_as_data(self):
        actor = "base.user_admin'\nraise RuntimeError()"
        code = shell_script({'user': actor, 'code': 'print(env.uid)'})
        compile(code, '<odoo shell>', 'exec')
        self.assertIn(repr(actor), code)

    def test_shell_accepts_multiline_python_and_selects_actor_before_code(self):
        code = "from odoo.fields import Command\nprint(env.user, self, Command.link(1))"
        params = {'code': code}
        self.assertEqual(validate('odoo_shell', params), 'shell')
        self.assertEqual(shell_script(params), code)
        script = shell_script(dict(params, user='base.user_demo'))
        compile(script, '<shell>', 'exec')
        self.assertLess(script.index('self = env.user'), script.index(repr(code)))
        self.assertNotIn('env.cr.commit()', script)

    @patch('operations.db.drop')
    @patch('operations.db._create_empty_database')
    @patch('operations.prerequisites')
    @patch('operations.installed')
    def test_disposable_lifecycle_cleanup_on_failure(self, installed, prerequisites, create, drop):
        def run(stage, database, *args, **kwargs):
            create.assert_called_once_with(database)
            if stage == 'standalone':
                self.assertEqual(kwargs['command'], ('lifecycle',))
                msg = 'failed script'
                raise ValueError(msg)
            self.assertEqual(args, ('-i', 'probe', '--without-demo', '--no-http'))

        with self.assertRaisesRegex(ValueError, 'failed script'):
            lifecycle_checks(run, 'probe', 'standalone')
        scratch = create.call_args.args[0]
        self.assertRegex(scratch, r'^test_pi_[a-f0-9]{32}$')
        installed.assert_called_once_with(scratch, 'probe')
        prerequisites.assert_called_once_with(scratch)
        drop.assert_called_once_with(scratch)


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

    def test_staged_format_preview_uses_index_and_keeps_worktree(self):
        js = self.addon / 'static/src/example.js'
        js.parent.mkdir(parents=True)
        js.write_text('export const x=1\n')
        self.git('add', 'check_fixture')
        js.write_text('export const x=2\n')
        before = self.git('diff', '--cached')
        javascript(self.addon, 'format-staged', self.base, self.root, BUILD)
        preview, = self.root.glob('check_fixture_format-staged_*/addons/check_fixture/static/src/example.js')
        self.assertEqual(preview.read_text(), 'export const x = 1;\n')
        self.assertEqual(js.read_text(), 'export const x=2\n')
        self.assertEqual(self.git('diff', '--cached'), before)

    def test_migration_catalog_and_theme_scaffold(self):
        scripts = set(upgrade_scripts())
        self.assertIn('19.4-00-ir-access.py', scripts)
        self.assertIn('owl3-migration.py', scripts)
        self.assertNotIn('tools_etree.py', scripts)
        target = self.root / 'theme_probe'
        result = source(target, 'scaffold', {'template': 'theme'}, self.root, None)
        self.assertTrue((Path(result.removeprefix('Scaffold preview ')) / '__manifest__.py').exists())
        self.assertFalse(target.exists())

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
