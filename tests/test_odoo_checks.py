"""Integration tests against the reference checkout and private tooling. No database needed."""

import ast
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import ClassVar
from unittest.mock import Mock, patch

from check_addon import (
    BUILD,
    CHECKOUT,
    check_test_code,
    lint_cases,
    python_format,
    python_lint,
)
from odoo import models, tools
from odoo.addons.test_lint.tests import test_override_signatures
from operations import (
    ACTIONS,
    JS_ACTIONS,
    focused_tags,
    lifecycle,
    lifecycle_checks,
    operate,
    shell_script,
    validate,
)
from previews import javascript, source, upgrade_scripts
from run_odoo import check_log, hoot_result, runner, suite_checks
from scoped_lint import AddonRegistry, check_test_imports, scoped_method


class TestAuthoringChecks(unittest.TestCase):
    @patch('check_addon.changed_line')
    def test_python_lint_all_reports_test_violations_without_a_diff(self, changed):
        with tempfile.TemporaryDirectory() as directory:
            addon = Path(directory).resolve()
            subprocess.run(['git', 'init', '-q', addon], check=True)
            (addon / 'tests').mkdir()
            path = addon / 'tests/test_offer.py'
            for call, error in [('self.assertEqual(a, b)', 'requires msg='),
                                ('self.env.cr.commit()', 'Never commit')]:
                path.write_text(call)
                with self.subTest(call=call), self.assertRaisesRegex(ValueError, error):
                    python_lint(addon)
            changed.assert_not_called()

    def test_loader_must_discover_test_files_but_can_skip_helpers(self):
        with tempfile.TemporaryDirectory() as directory:
            addon = Path(directory)
            (addon / 'tests').mkdir()
            (addon / 'tests/test_helpers.py').write_text('class Factory: pass')
            path = addon / 'tests/test_offer.py'
            path.write_text('class TestOffer(BaseCommon):\n    def test_accept(self): pass')
            with self.assertRaisesRegex(ValueError, 'test_offer.py.*__init__.py'):
                check_test_imports(addon, [])
            check_test_imports(addon, [SimpleNamespace(__file__=str(path))])

    @patch('check_addon.changed_line', return_value=True)
    def test_assertions_require_explicit_messages_where_supported(self, changed):
        with tempfile.TemporaryDirectory() as directory:
            addon = Path(directory)
            path = addon / 'test_offer.py'
            for call in ('self.assertEqual(a, b)', 'self.assertTrue(ok, "reason")',
                         'self.assertFalse(ok, msg="  ")', 'self.assertIn(a, b, msg=None)',
                         'with self.assertRaises(AccessError): pass'):
                path.write_text(call)
                with self.subTest(call=call), self.assertRaisesRegex(ValueError, 'requires msg='):
                    check_test_code(addon, 'base', path)
            path.write_text("""
self.assertEqual(a, b, msg=f"Offer {offer} must set the buyer. Check action_accept.")
with self.assertRaises(AccessError, msg=reason): pass
self.assertRaises(AccessError, tag.unlink)
self.assertRecordValues(records, expected)
self.assertQueryCount(1)
""")
            check_test_code(addon, 'base', path)
            changed.return_value = False
            path.write_text('self.assertEqual(a, b)')
            check_test_code(addon, 'base', path)

    @patch('check_addon.changed_line')
    def test_only_changed_direct_test_cursor_commits_are_blocked(self, changed):
        with tempfile.TemporaryDirectory() as directory:
            addon = Path(directory)
            path = addon / 'test_offer.py'
            changed.return_value = True
            for cursor in ('self.cr', 'cls.cr', 'self.env.cr', 'cls.env.cr'):
                path.write_text(f'{cursor}.commit()')
                with self.subTest(cursor=cursor), self.assertRaisesRegex(ValueError, 'test_offer.py:1'):
                    check_test_code(addon, 'base', path)
            changed.return_value = False
            check_test_code(addon, 'base', path)
            changed.return_value = True
            path.write_text('self.env.cr.postcommit.run()\nother.commit()\n# self.cr.commit()')
            check_test_code(addon, 'base', path)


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
        grouped = {
            'cloc': 'odoo_source', 'scaffold': 'odoo_source', 'upgrade_code': 'odoo_source',
            'duplicate': 'odoo_populate', 'neutralize': 'odoo_db', 'start': 'odoo_server',
        }
        for name in commands - excluded:
            if name in grouped:
                self.assertIn(name, ACTIONS[grouped[name]])
            else:
                self.assertIn(f'odoo_{name}', ACTIONS)
        self.assertEqual(subcommands, {
            'db': (set(ACTIONS['odoo_db']) - {'neutralize'}) | {'duplicate', 'rename'},
            'module': {'install', 'upgrade', 'list', 'uninstall', 'force-demo'},
            'i18n': set(ACTIONS['odoo_i18n']),
        })
        self.assertLessEqual(subcommands['module'], ACTIONS['odoo_module'].keys())

    def test_cli_reference_matches_parsers(self):
        # Audit the published matrix itself, including aliases, positionals and
        # excluded commands. No parser discovery or extra tokens at Pi startup.
        doc = (Path(__file__).resolve().parents[1] / 'docs/odoo-cli.md').read_text()
        commands, server = doc.split('## Shared server parser')
        rows = dict(re.findall(r'^\| `([^`]+)` \| ([^|]+) \|', commands, re.MULTILINE))

        def flags(text):
            return set(re.findall(r'(?<![\w-])--?[a-zA-Z][\w-]*', text))

        expected = {name: set() for name in rows}
        for pattern in ('odoo/cli/*.py', 'odoo/addons/*/cli/*.py', 'addons/*/cli/*.py'):
            for path in CHECKOUT.glob(pattern):
                tree = ast.parse(path.read_bytes())
                for call in ast.walk(tree):
                    if not isinstance(call, ast.Call) or getattr(call.func, 'attr', '') not in ('add_argument', 'add_option'):
                        continue
                    parser = call.func.value
                    owner = (parser.id if isinstance(parser, ast.Name) else parser.attr).removesuffix('_parser')
                    name = path.stem if owner in ('parser', 'group') else f'{path.stem} {owner}'
                    # The module CLI registers dry-run in a loop over three subparsers.
                    names = [name]
                    if name == 'module' and call.args[0].value == '-n':
                        loop, = [n for n in ast.walk(tree) if isinstance(n, ast.For) and call in ast.walk(n)]
                        names = ['module ' + item.id.removesuffix('_parser') for item in loop.iter.elts]
                    for key in names:
                        expected[key].update(arg.value for arg in call.args)
        for name, arguments in expected.items():
            # Lowercase bare words are positional names, values use uppercase placeholders.
            args = rows[name] if rows[name].startswith('`') else ''
            positionals = set(re.findall(r'(?:^`| |\[)([a-z_]+)(?= |\.|\]|`)', args))
            self.assertEqual(flags(rows[name]) | positionals, arguments, name)

        parser = tools.config.parser
        options = {flag for group in (parser, *parser.option_groups) for opt in group.option_list
                   for flag in opt._short_opts + opt._long_opts}
        table = server.split('## Checkout differences')[0]
        self.assertEqual(flags(table), options)

    def test_helper_options(self):
        options = {
            'addons/mail/static/scripts/odoo-mailgate.py': 'database debug host password port proto retry-status userid',
            'odoo/tests/test_module_operations.py': 'addons-path data-dir database no-reinstall resume-at skip standalone uninstall',
        }
        for path, names in options.items():
            with self.subTest(path=path):
                tree = ast.parse((CHECKOUT / path).read_bytes())
                flags = {
                    arg.value[2:] for call in ast.walk(tree)
                    if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr in ('add_argument', 'add_option')
                    for arg in call.args if isinstance(arg, ast.Constant) and str(arg.value).startswith('--')
                }
                self.assertEqual(flags, set(names.split()))

    def test_addon_requirements_and_command_discovery(self):
        # The plotter ships its own dependencies. Real blueprints use Faker.
        requirements = {p.relative_to(CHECKOUT).as_posix() for p in CHECKOUT.glob('addons/*/requirements.txt')}
        self.assertEqual(requirements, {'addons/populate/requirements.txt'})
        packages = {line.split('==')[0] for line in (CHECKOUT / 'addons/populate/requirements.txt').read_text().splitlines()
                    if line.strip() and not line.startswith('#')}
        self.assertEqual(packages, {'faker'})
        help_text = subprocess.check_output([sys.executable, '-B', CHECKOUT / 'odoo-bin', 'populate', '--help'],
                                            cwd=CHECKOUT, text=True)
        self.assertIn('--blueprint', help_text)
        self.assertIn('--resume', help_text)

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
        iot = 'setup/iot_box_builder/overwrite_before_init/etc/'
        self.assertEqual(scripts, {
            # Packaging, OS setup, IoT images and host sandbox launchers.
            'debian/rules', 'setup/debinstall.sh', 'setup/package.py', 'setup/requirements-check.py',
            'setup/iot_box_builder/iot_box_builder.py',
            *(iot + name for name in ('init_image.sh', 'led_manager.sh', 'odoo_bluetooth_service.sh', 'rc.local', 'setup_ramdisks.sh')),
            *(f'setup/sandboxing/bwrap/bwrap-{name}.sh' for name in ('claude', 'opencode', 'pi')),
            'odoo-bin', 'odoo/cli/upgrade_code.py', 'odoo/tests/test_module_operations.py',
            'addons/mail/static/scripts/odoo-mailgate.py', 'addons/populate/scripts/plot_distributions.py',
            'addons/web/tooling/enable.sh', 'addons/web/tooling/refresh.sh', 'addons/web/tooling/hooks/pre-commit',
            # Upstream maintenance, repository cleanup and library self-tests.
            'addons/web/tooling/icons/generate_icons.py', 'addons/web/tooling/disable.sh', 'addons/web/tooling/reload.sh',
            'doc/cla/stats.py', 'odoo/tools/appdirs.py', 'odoo/tools/which.py',
        })
        package = json.loads((CHECKOUT / 'addons/web/tooling/_package.json').read_bytes())
        self.assertEqual(set(package['scripts']), {a.removeprefix('js-') for a in JS_ACTIONS} | {'lint-web', 'format-staged'})


class OperationTest(unittest.TestCase):
    def test_action_field_validation(self):
        for action in ('status', 'list'):
            self.assertEqual(validate('odoo_module', {'action': action}), action)
            with self.assertRaisesRegex(ValueError, 'omit disposable, with_demo'):
                validate('odoo_module', {'action': action, 'disposable': True, 'with_demo': False})
        with self.assertRaisesRegex(ValueError, 'requires archive'):
            validate('odoo_db', {'action': 'load'})
        for fields in ({'script': 'migration.py'}, {'from': '19.0', 'to': '20.0'}):
            self.assertEqual(validate('odoo_source', {'action': 'upgrade_code', **fields}), 'upgrade_code')
        for action in ACTIONS['odoo_source']:
            if action.endswith('-all'):
                self.assertEqual(validate('odoo_source', {'action': action}), action)
            if action.endswith('-diff'):
                with self.assertRaisesRegex(ValueError, 'requires base'):
                    validate('odoo_source', {'action': action})
                self.assertEqual(validate('odoo_source', {'action': action, 'base': 'abcdef0'}), action)
        with self.assertRaisesRegex(ValueError, 'Unsupported operation'):
            validate('odoo_server', {'action': 'stop'})

    def test_native_test_modes(self):
        for mode in ('run', 'install', 'upgrade'):
            self.assertEqual(validate('odoo_test', {'mode': mode, 'selector': 'TestLoan'}), 'test')
        for mode in ('registry', 'suite', 'standalone'):
            with self.assertRaisesRegex(ValueError, 'Invalid test mode'):
                validate('odoo_test', {'mode': mode, 'selector': 'TestLoan'})

    def test_focused_selection_requires_one_class_or_hoot(self):
        for fields in ({'test_tags': ['standard']}, {'file': 'tests/test_loan.py'}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                validate('odoo_test', {'mode': 'run', **fields})
        for selector in ('TestLoan,TestPayment', 'TestA.test_a,TestB.test_b', 'hoot/probe[@other/suite]',
                         'hoot/probe[@probe/a/x,@probe/b/y]', 'hoot/probe[@probe/a,-@other/b]'):
            with self.subTest(selector=selector), self.assertRaises(ValueError):
                focused_tags('probe', selector)
        batch = 'hoot/probe[@probe/form/save,@probe/form/cancel]'
        self.assertEqual(focused_tags('probe', batch), batch)

    @patch('operations.installed')
    def test_lifecycle_server_options(self, _installed):
        run = Mock()
        with tempfile.TemporaryDirectory() as directory:
            addon = Path(directory)
            script = addon / 'pre.py'
            script.touch()
            args = SimpleNamespace(addon=addon)
            lifecycle(run, 'probe', 'test_probe', 'upgrade', args=args, params={
                'pre_upgrade_scripts': 'pre.py', 'load_language': ['vi_VN', 'fr_FR'], 'i18n_overwrite': True,
            })
            run.assert_called_once_with('upgrade', 'test_probe', '-u', 'probe', '--i18n-overwrite',
                                        '--load-language=vi_VN,fr_FR', f'--pre-upgrade-scripts={script}', '--no-http')
            (addon / 'link.py').symlink_to(script)
            for path in ('../pre.py', 'link.py', str(script)):
                with self.assertRaises(ValueError):
                    lifecycle(run, 'probe', 'test_probe', 'upgrade', args=args, params={'pre_upgrade_scripts': path})
        lifecycle(run, 'probe', 'test_probe', 'install', params={'with_demo': True, 'skip_auto_install': True})
        run.assert_called_with('install', 'test_probe', '-i', 'probe', '--with-demo', '--skip-auto-install', '--no-http')
        lifecycle(run, 'probe', 'test_probe', 'install', params={'with_demo': False, 'skip_auto_install': False})
        run.assert_called_with('install', 'test_probe', '-i', 'probe', '--without-demo', '--no-http',
                               env_overrides={'ODOO_SKIP_AUTO_INSTALL': 'False'})
        lifecycle(run, 'probe', 'test_probe', 'reinit')
        run.assert_called_with('reinit', 'test_probe', '--reinit', 'probe', '--no-http')

    def test_rejects_cross_scope_and_mismatched_arguments(self):
        for tool, params in [
            ('odoo_db', {'action': 'drop', 'database': 'non_task_db'}),
            ('odoo_module', {'action': 'install', 'flags': '-u all'}),
            ('odoo_test', {'selector': 'TestA.test_foo,/base'}),
            ('odoo_test', {'selector': 'TestA', 'mode': 'reset'}),
            ('odoo_shell', {'action': 'read', 'model': 'res.partner'}),
            ('odoo_shell', {'action': 'count', 'model': 'res.partner', 'values': {}}),
            ('odoo_shell', {'code': '  '}),
            ('odoo_shell', {'code': 'print(env)', 'database': 'test_other'}),
            ('odoo_server', {'action': 'mailgate', 'message': 'test', 'host': 'example.invalid', 'port': 8080}),
            ('odoo_shell', {'action': 'create', 'model': 'res.partner', 'values': {'name': 'A'}, 'code': 'pass'}),
            ('odoo_module', {'action': 'standalone'}),
            ('odoo_module', {'action': 'cycle'}),
            ('odoo_test', {'mode': 'standalone', 'selector': 'TestProbe'}),
            ('odoo_db', {'action': 'load'}),
            ('odoo_source', {'action': 'format-staged'}),
            ('odoo_source', {'action': 'scaffold', 'template': '../other'}),
            ('odoo_populate', {'action': 'duplicate', 'models': 'res.partner'}),
            ('odoo_i18n', {'action': 'import', 'file': 'i18n/vi.po'}),
            ('odoo_source', {'action': 'upgrade_code'}),
            ('odoo_source', {'action': 'upgrade_code', 'script': 'x.py', 'from': '19.0'}),
            ('odoo_source', {'action': 'upgrade_code', 'from': '19.0', 'glob': '../*.py'}),
            ('odoo_populate', {'action': 'resume', 'blueprint': 'demo'}),
            ('odoo_populate', {'action': 'generate', 'blueprint': 'demo', 'jobs': 0}),
            ('odoo_populate', {'action': 'duplicate', 'models': 'res.partner', 'factors': [2, 3]}),
            ('odoo_test', {'tag': 'standard/base'}),
            ('odoo_test', {'file': '../base/tests/test_x.py'}),
            ('odoo_test', {'file': 'tests/test_a.py', 'tag': 'slow'}),
            ('odoo_test', {'test_tags': ['slow'], 'selector': 'TestLoan'}),
            ('odoo_test', {'debug': 'odoo:ERROR'}),
            ('odoo_module', {'action': 'upgrade', 'dry_run': True, 'i18n_overwrite': True}),
            ('odoo_module', {'action': 'install', 'pre_upgrade_scripts': 'pre.py'}),
            ('odoo_module', {'action': 'reinit', 'outdated': True}),
            ('odoo_db', {'action': 'neutralize', 'archive': 'other.zip'}),
            ('odoo_i18n', {'action': 'import', 'file': 'i18n/vi.po', 'language': ['vi', 'fr']}),
            ('odoo_module', {'action': 'install', 'disposable': True}),
            ('odoo_server', {'action': 'start', 'port': 8069}),
            ('odoo_test', {'port': 8069}),
            ('odoo_server', {'action': 'start', 'max_cron_threads': -1}),
        ]:
            with self.subTest(tool=tool), self.assertRaises(ValueError):
                validate(tool, params)

    @patch('operations.installed')
    @patch('operations.prerequisites')
    @patch('operations.db.exist', return_value=True)
    def test_native_arguments(self, *_):
        for tool, p, command, options in [
            ('odoo_populate', {'action': 'generate', 'blueprint': 'Common - Partners'},
             ('populate',), ('--blueprint=Common - Partners',)),
            ('odoo_populate', {'action': 'generate', 'blueprint': 'probe.bp', 'seed': 0, 'scale': 10, 'jobs': 'auto', 'profile': True},
             ('populate',), ('--profile', '--blueprint=probe.bp', '--seed', '0', '--scale', '10', '--jobs', 'auto')),
            ('odoo_populate', {'action': 'resume'}, ('populate',), ('--resume',)),
            ('odoo_populate', {'action': 'resume', 'session': 7, 'profile': True}, ('populate',), ('--profile', '--resume', '7')),
            ('odoo_populate', {'action': 'duplicate', 'models': ['res.partner', 'product.template'], 'factors': 2, 'sep': '-'},
             ('duplicate',), ('--models', 'res.partner,product.template', '--factors', '2', '--sep=-')),
            ('odoo_module', {'action': 'upgrade', 'dry_run': True, 'outdated': True},
             ('module', 'upgrade'), ('probe', '--dry-run', '--outdated')),
            ('odoo_module', {'action': 'uninstall', 'disposable': False}, ('module', 'uninstall'), ('probe',)),
            ('odoo_i18n', {'action': 'loadlang', 'language': ['vi', 'fr']}, ('i18n', 'loadlang'), ('-l', 'vi', 'fr')),
            ('odoo_db', {'action': 'neutralize', 'stdout': True}, ('neutralize',), ('--stdout',)),
            ('odoo_db', {'action': 'neutralize'}, ('neutralize',), ()),
        ]:
            with self.subTest(tool=tool, params=p):
                run = Mock(return_value='OK')
                operate(tool, validate(tool, p), p, SimpleNamespace(database='test_probe'), 'probe', run)
                run.assert_called_once_with(p['action'], 'test_probe', *options, command=command)

    @patch.dict(os.environ, ODOO_RC='/workspace/config/odoo.conf')
    @patch('run_odoo.subprocess.run')
    def test_populate_uses_baseline_config_and_task_overrides(self, execute):
        execute.return_value = SimpleNamespace(returncode=0, stdout='OK')
        with tempfile.TemporaryDirectory() as directory:
            args = SimpleNamespace(logs=Path(directory))
            run = runner(args, 'probe', {'checks': []}, BUILD)
            run('generate', 'test_probe', '--blueprint=probe.bp', command=('populate',))
            env = execute.call_args.kwargs['env']
            self.assertEqual(env['ODOO_RC'], '/workspace/config/odoo.conf')
            self.assertEqual(env['PGDATABASE'], 'test_probe')
            self.assertTrue(Path(env['ODOO_LOGFILE']).is_relative_to(directory))
            self.assertEqual(env['ODOO_LOG_DB'], '')
            self.assertEqual(execute.call_args.args[0][2:], [
                str(CHECKOUT / 'odoo-bin'), 'populate', '-d', 'test_probe', '--blueprint=probe.bp',
            ])

    @patch('operations.db.exist', return_value=True)
    @patch('operations.prerequisites')
    @patch('operations.installed')
    @patch('operations.sys.stdout')
    @patch('operations.os.execve', side_effect=SystemExit)
    def test_server_uses_explicit_options_for_this_start(self, execute, *_):
        args = SimpleNamespace(database='test_probe', logs=Path('/tmp'))
        for options in ({'max_cron_threads': 0, 'limit_time_real': 0,
                         'log_level': 'debug', 'log_handler': ['odoo.http:DEBUG']}, {}):
            params = {'action': 'start', **options}
            with self.assertRaises(SystemExit):
                operate('odoo_server', validate('odoo_server', params), params, args, 'probe', Mock())
            argv = execute.call_args.args[1]
            self.assertNotIn('-c', argv)
            self.assertIn('--http-port=0', argv)
            self.assertIn('--log-handler=odoo.service.server:INFO', argv)
            self.assertEqual([arg for arg in argv if str(arg).startswith('--max-cron-threads')],
                             ['--max-cron-threads=0'] if options else [])
            for option in ('--limit-time-real=0', '--log-level=debug', '--log-handler=odoo.http:DEBUG'):
                self.assertEqual(option in argv, bool(options))

    @patch('run_odoo.check_log', return_value='OK')
    @patch('run_odoo.subprocess.run')
    def test_tests_bind_an_ephemeral_port(self, execute, _check):
        execute.return_value = SimpleNamespace(returncode=0, stdout='')
        with tempfile.TemporaryDirectory() as directory:
            args = SimpleNamespace(logs=Path(directory), port=0)
            run = runner(args, 'probe', {'checks': []}, BUILD)
            run('focused', 'test_probe', tags='/probe')
            self.assertIn('--http-port=0', execute.call_args.args[0])

    @patch('operations.installed')
    @patch('operations.prerequisites')
    @patch('operations.db.exist', return_value=True)
    @patch('operations.sql_db.db_connect')
    def test_populate_preparation_and_interruption(self, connect, *_):
        args = SimpleNamespace(database='test_probe')
        cursor = connect.return_value.cursor.return_value.__enter__.return_value
        for state, action in [('installed', 'upgrade'), ('uninstalled', 'install')]:
            cursor.fetchone.return_value = (state,)
            run = Mock()
            operate('odoo_populate', 'prepare', {}, args, 'probe', run)
            run.assert_called_once_with('prepare', 'test_probe', 'populate', command=('module', action))
        run = Mock(return_value='Created populate session 7\nPopulate interrupted by user')
        with self.assertRaisesRegex(ValueError, 'interrupted'):
            operate('odoo_populate', 'generate', {'blueprint': 'probe.bp'}, args, 'probe', run)
        run.return_value = 'Resuming populate session 7'
        self.assertIn('session 7', operate('odoo_populate', 'resume', {}, args, 'probe', run))

    @patch('operations.installed')
    def test_focused_execution_needs_the_requested_test(self, _installed):
        started = ' INFO test_probe odoo.addons.probe.tests.test_loan: Starting TestLoan.test_send ...'
        for text in ('', started.replace('addons.probe', 'addons.other'), started.replace('TestLoan', 'TestLoanOther'),
                     started + '\n INFO test_probe odoo.addons.probe.tests.test_loan: skipped TestLoan.test_send : disabled'):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, 'did not execute'):
                lifecycle(Mock(return_value=text), 'probe', 'test_probe', 'run', 'TestLoan')
        batch = 'TestLoan.test_send,TestLoan.test_read'
        with self.assertRaisesRegex(ValueError, 'TestLoan.test_read did not execute'):
            lifecycle(Mock(return_value=started), 'probe', 'test_probe', 'run', batch)
        run = Mock(return_value=started + '\n' + started.replace('test_send', 'test_read'))
        self.assertIn('2 executed', lifecycle(run, 'probe', 'test_probe', 'run', batch))
        run.assert_called_once_with('focused', 'test_probe', tags='/probe:TestLoan.test_send,/probe:TestLoan.test_read')
        for mode, options in [('run', ()), ('upgrade', ('-u', 'probe')), ('install', ('-i', 'probe'))]:
            run = Mock(return_value=started)
            self.assertIn('1 executed', lifecycle(run, 'probe', 'test_probe', mode, 'TestLoan'))
            run.assert_called_once_with('focused', 'test_probe', *options, tags='/probe:TestLoan')

    @patch('operations.installed')
    @patch('operations.prerequisites')
    @patch('operations.db.exist', return_value=True)
    def test_module_and_server_use_their_native_multi_module_syntax(self, *_):
        args = SimpleNamespace(database='test_probe')
        run = Mock(return_value='OK')
        operate('odoo_module', 'upgrade', {'action': 'upgrade'}, args, 'probe,storage', run)
        run.assert_called_once_with('upgrade', 'test_probe', 'probe', 'storage', command=('module', 'upgrade'))
        run.reset_mock()
        lifecycle(run, 'probe,storage', 'test_probe', 'install')
        run.assert_called_once_with('install', 'test_probe', '-i', 'probe,storage', '--no-http')
        run = Mock(return_value='[HOOT] Passed 3 tests (5 assertions)')
        operate('odoo_test', 'test', {'mode': 'run', 'selector': 'hoot/probe[@probe/form]'}, args, 'probe', run)
        run.assert_called_once_with('focused', 'test_probe', tags='hoot/probe[@probe/form]')

    @patch('operations.installed')
    def test_same_named_skipped_test_in_another_addon(self, _installed):
        run = Mock(return_value=(
            ' INFO test_probe odoo.addons.probe.tests.test_loan: Starting TestLoan.test_send ...\n'
            ' INFO test_probe odoo.addons.storage.tests.test_loan: skipped TestLoan.test_send : disabled'
        ))
        summary = lifecycle(run, 'probe,storage', 'test_probe', 'upgrade', 'TestLoan')
        self.assertIn('1 executed, 1 skipped', summary)
        run.assert_called_once_with('focused', 'test_probe', '-u', 'probe,storage',
                                    tags='/probe:TestLoan,/storage:TestLoan')
        check_log('1 WARNING test_probe odoo.addons.storage: bad data', 'test_probe', 'probe,storage', tests=False)

    @patch('run_odoo.installed')
    def test_browser_execution_required_but_screenshot_optional(self, _installed):
        with tempfile.TemporaryDirectory() as directory:
            addon = Path(directory)
            (addon / 'tests').mkdir()
            (addon / 'tests/test_ui.py').write_text('class TestLoanVisual: pass')
            prefix = ' INFO test_probe odoo.addons.probe.tests.test_ui: '
            suite = prefix + 'Starting TestLoan.test_send ...'
            visual = prefix + 'Starting TestLoanVisual.test_submit ...'

            def check(output):
                report = {'checks': [], 'logs': ['probe.log'], 'screenshots': []}
                suite_checks(Mock(side_effect=[suite, output]), {'probe': addon}, 'test_probe',
                             report, [], visual_required=True)
                return report['screenshots']

            self.assertEqual(check(visual), [])
            image = addon / 'form.png'
            image.write_bytes(b'fixture')
            capture = f'\nScreenshot in: {image}'
            self.assertEqual(check(visual + capture), [str(image)])
            for output in ('', suite, visual + '\n' + prefix + 'skipped TestLoanVisual.test_submit : disabled'):
                with self.assertRaisesRegex(ValueError, 'skipped or no browser tests'):
                    check(output + capture)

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
            if stage == 'uninstall':
                self.assertEqual(kwargs['command'], ('module', 'uninstall'))
                self.assertEqual(args, ('probe',))
                raise ValueError('failed uninstall')
            self.assertEqual(args, ('-i', 'probe', '--no-http'))

        with self.assertRaisesRegex(ValueError, 'failed uninstall'):
            lifecycle_checks(run, 'probe', 'uninstall')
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
            _fields: ClassVar = {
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

    def run_checks(self, database=None):
        script = Path(__file__).resolve().parents[1] / 'extensions/odoo_tools/operations.py'
        selection = {'addons': [str(self.addon)], 'database': database or 'test_check_fixture'}
        tool = 'odoo_verify' if database else 'odoo_source'
        payload = {'base': self.base}
        if not database:
            payload['action'] = 'check-diff'
        env = {**os.environ, 'ODOO_ADDONS_PATH': str(self.root)}
        return subprocess.run(
            [sys.executable, '-B', script, tool, json.dumps(selection), self.root, json.dumps(payload)],
            capture_output=True, text=True, check=False, env=env,
        )

    def test_python_format_scope(self):
        unchanged = self.addon / 'unchanged.py'
        changed = self.addon / 'changed.py'
        unchanged.write_text('x=1\n')
        changed.write_text('x=2\n')
        self.git('add', 'check_fixture')
        self.git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'Fixture')
        base = self.git('rev-parse', 'HEAD').strip()
        changed.write_text('x=2\ny=3\n')
        (self.addon / 'tests/test_example.py').unlink()
        fresh = self.addon / 'fresh.py'
        fresh.write_text('x=4\n')
        (self.addon / '.gitignore').write_text('ignored.py\n')
        ignored = self.addon / 'ignored.py'
        sibling = self.root / 'broken_sibling/example.py'
        for path in (ignored, sibling):
            path.write_text('x=5\n')
        python_format([self.addon], base)
        self.assertEqual(changed.read_text(), 'x = 2\ny = 3\n')
        self.assertEqual(fresh.read_text(), 'x = 4\n')
        self.assertEqual(unchanged.read_text(), 'x=1\n')
        python_format([self.addon])
        self.assertEqual(unchanged.read_text(), 'x = 1\n')
        for path in (ignored, sibling):
            self.assertEqual(path.read_text(), 'x=5\n')
        self.assertIn('already formatted', python_format([self.addon]))

    def test_python_format_rejects_invalid_inputs(self):
        valid = self.addon / 'example.py'
        valid.write_text('x=1\n')
        broken = self.addon / 'broken.py'
        broken.write_text('x = (\n')
        with self.assertRaisesRegex(ValueError, 'broken.py'):
            python_format([self.addon])
        self.assertEqual(valid.read_text(), 'x=1\n')
        broken.unlink()
        broken.symlink_to(self.root / 'broken_sibling/__init__.py')
        with self.assertRaisesRegex(ValueError, 'symlink'):
            python_format([self.addon])
        self.assertEqual(valid.read_text(), 'x=1\n')

    def test_python_format_rejects_hard_link_to_sibling(self):
        sibling = self.root / 'broken_sibling/example.py'
        sibling.write_text('x=1\n')
        (self.addon / 'link.py').hardlink_to(sibling)
        with self.assertRaisesRegex(ValueError, 'hard-linked'):
            python_format([self.addon])
        self.assertEqual(sibling.read_text(), 'x=1\n')

    def test_python_lint_scopes(self):
        path = self.addon / 'example.py'
        path.write_text('value = missing_name\n')
        self.git('add', 'check_fixture')
        self.git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'Fixture')
        base = self.git('rev-parse', 'HEAD').strip()
        self.assertIn('no Python files', python_lint(self.addon, base))
        with self.assertRaisesRegex(ValueError, 'F821'):
            python_lint(self.addon)
        self.assertEqual(path.read_text(), 'value = missing_name\n')
        path.unlink()
        (self.addon / 'fresh.py').write_text('value = 1\n')
        self.assertIn('passed for 1 file', python_lint(self.addon, base))
        (self.addon / 'link.py').symlink_to(self.root / 'broken_sibling/__init__.py')
        with self.assertRaisesRegex(ValueError, 'symlink'):
            python_lint(self.addon, base)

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
        self.assertIn('Static checks passed', fixed.stdout)

    def test_web_format_and_syntax(self):
        (self.addon / 'tests/__init__.py').write_text('from . import test_example\n')
        js = self.addon / 'static/src/example.js'
        js.parent.mkdir(parents=True)
        js.write_text("export const text='hello'\n")
        self.assertIn('prettier/prettier', self.run_checks().stderr)
        js.write_text('export const text = "hello";\n')
        js.with_suffix('.xml').write_text('<templates><broken></templates>')
        self.assertIn('mismatch', self.run_checks().stderr)

    def test_js_format_preview_keeps_index_and_worktree(self):
        js = self.addon / 'static/src/example.js'
        js.parent.mkdir(parents=True)
        js.write_text('export const x=1\n')
        self.git('add', 'check_fixture')
        js.write_text('export const x=2\n')
        before = self.git('diff', '--cached')
        javascript(self.addon, 'js-format-diff', self.base, self.root, BUILD)
        preview, = self.root.glob('check_fixture_js-format-diff_*/addons/check_fixture/static/src/example.js')
        self.assertEqual(preview.read_text(), 'export const x = 2;\n')
        self.assertEqual(js.read_text(), 'export const x=2\n')
        self.assertEqual(self.git('diff', '--cached'), before)

    def test_migration_catalog_and_theme_scaffold(self):
        scripts = set(upgrade_scripts())
        self.assertIn('19.4-00-ir-access.py', scripts)
        self.assertIn('owl3-migration.py', scripts)
        self.assertNotIn('tools_etree.py', scripts)
        target = self.root / 'theme_probe'
        result = source(target, 'scaffold', {'template': 'theme'}, self.root)
        self.assertTrue((Path(result.removeprefix('Scaffold preview ')) / '__manifest__.py').exists())
        self.assertFalse(target.exists())

    def test_migration_range_and_dry_run_preserve_addon(self):
        xml = self.addon / 'filter.xml'
        original = '<search><filter date="date" start_month="-1"/></search>'
        xml.write_text(original)
        for dry in (True, False):
            params = {'from': '19.5', 'to': '20.0', 'glob': '**/*.xml', 'dry_run': dry}
            result = source(self.addon, 'upgrade_code', params, self.root)
            preview = Path(result.split('in preview ')[1].removesuffix('. See changes.log.'))
            self.assertIn('updated:', (preview / 'changes.log').read_text())
            self.assertEqual('start_month' in (preview / self.addon.name / xml.name).read_text(), dry)
            self.assertEqual(xml.read_text(), original)

    def test_invalid_database_rejected_before_connecting(self):
        for invalid in ['non_task_db', 'test_fixture,non_task_db', 'test_fixture -d other']:
            failed = self.run_checks(database=invalid)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn('task QA database', failed.stderr)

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
        ):
            with self.subTest(text=text), self.assertRaises(ValueError):
                check_log(text, 'test_probe', 'probe')


if __name__ == '__main__':
    unittest.main()
