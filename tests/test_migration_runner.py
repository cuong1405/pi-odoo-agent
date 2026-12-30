"""Exercise Pi's Python boundary without starting Odoo or PostgreSQL."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch


class MigrationRunnerTest(unittest.TestCase):
    def test_verification_stops_before_expensive_checks(self):
        checks = MagicMock()
        stubs = {name: MagicMock() for name in (
            'odoo', 'odoo.modules', 'odoo.tests.common', 'odoo.tests.tag_selector', 'previews',
        )}
        with patch.dict(sys.modules, stubs | {'check_addon': checks}):
            import operations
            with patch.multiple(operations, runner=MagicMock(), prerequisites=MagicMock(),
                                installed=MagicMock(), registry_checks=MagicMock(), suite_checks=MagicMock()):
                args = SimpleNamespace(database='test_loan')
                checks.check_targets.side_effect = ValueError('static failure')
                operations.registry_checks.side_effect = ValueError('registry failure')
                for failure in ('static failure', 'registry failure'):
                    with self.assertRaisesRegex(ValueError, failure):
                        operations.execute('odoo_verify', '', {'base': 'abc'}, {}, args,
                                           {'logs': [], 'checks': []}, [Path('loan')], 'loan')
                    if failure == 'static failure':
                        operations.registry_checks.assert_not_called()
                        checks.check_targets.side_effect = None
                    operations.suite_checks.assert_not_called()
                operations.registry_checks.assert_called_once()

    def test_historical_install_and_current_upgrade(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ):
            workspace = Path(tmp)
            logs = workspace / 'session-logs'
            os.environ['PI_ODOO_SESSION_LOGS'] = str(logs)
            current = workspace / 'current'
            tree = workspace / 'historical'
            other = workspace / 'enterprise'
            for directory in (current, tree):
                (directory / 'addons/loan').mkdir(parents=True)
                (directory / 'dependencies').mkdir()
            other.mkdir()
            config = MagicMock(root_path=str(workspace / 'community/odoo'))
            database = 'test_loan-upgrade'
            config.__getitem__.side_effect = {
                'addons_path': [current / 'addons', current / 'dependencies', other],
                'db_name': [database], 'pidfile': False,
            }.__getitem__
            odoo = MagicMock()
            odoo.tools.config = config
            modules = MagicMock()
            stubs = {'odoo': odoo, 'odoo.modules': modules, 'odoo.tests.common': MagicMock(),
                     'odoo.tests.tag_selector': MagicMock(), 'previews': MagicMock()}
            with patch.dict(sys.modules, stubs):
                import operations
                import run_odoo

            def call(directory, **kwargs):
                addon = directory / 'addons/loan'
                modules.Manifest.for_addon.return_value = SimpleNamespace(path=addon)
                selection = {'addons': [str(addon)], 'database': database}
                if directory == tree:
                    selection.update(root=str(current), tree=str(tree))
                return operations.main('odoo_module', json.dumps(selection), str(workspace / 'storage'), json.dumps(kwargs))

            warning = '1 WARNING test_loan-upgrade odoo.addons.loan: historical record skipped'
            script = '1 INFO test_loan-upgrade odoo.modules.migration: module loan: Running upgrade 2.0 post-data'
            with patch.object(operations, 'prerequisites'), patch.object(operations, 'installed'), \
                    patch.object(run_odoo, 'versions', side_effect=['loan=1.0', 'loan=2.0']) as versions, \
                    patch('subprocess.run') as execute:
                execute.return_value = SimpleNamespace(returncode=0, stdout=warning)
                self.assertIn(warning, call(tree, action='install'))
                env = execute.call_args.kwargs['env']
                self.assertEqual(Path(env['ODOO_LOGFILE']).parent, logs)
                self.assertEqual(logs.stat().st_mode & 0o777, 0o700)
                self.assertFalse(list(workspace.glob('*.log')))
                self.assertFalse((workspace / 'storage').exists())
                self.assertEqual(env['ODOO_ADDONS_PATH'].split(','),
                                 list(map(str, [tree / 'addons', tree / 'dependencies', other])))
                # Pi starts a new helper with ODOO_ADDONS_PATH unset for each call.
                del os.environ['ODOO_ADDONS_PATH']
                call(current, action='upgrade', dry_run=True)
                versions.assert_not_called()
                execute.return_value.stdout = script + '\n' + warning
                result = call(current, action='upgrade', log_level='info', log_handler=['odoo.http:ERROR'])
                env = execute.call_args.kwargs['env']
                self.assertNotIn('ODOO_ADDONS_PATH', env)
                self.assertEqual(env['ODOO_LOG_HANDLER'], 'odoo.http:ERROR')
                self.assertEqual(env['ODOO_LOG_LEVEL'], 'info')
                self.assertEqual(env['PGDATABASE'], database)
                for expected in (warning, script, 'loan=1.0', 'loan=2.0', database):
                    self.assertIn(expected, result)

    def test_dump_and_export_stay_in_session_and_load_rejects_another_session(self):
        stubs = {name: MagicMock() for name in (
            'odoo', 'odoo.modules', 'odoo.tests.common', 'odoo.tests.tag_selector', 'previews',
        )}
        with patch.dict(sys.modules, stubs):
            import operations

        def run(stage, database, *options, **kwargs):
            if stage in ('dump', 'export'):
                Path(options[2]).write_bytes(b'output')

        with tempfile.TemporaryDirectory() as tmp, patch.object(operations.db, 'exist') as exists, \
                patch.object(operations, 'prerequisites'), patch.object(operations, 'installed'):
            args = SimpleNamespace(database='test_loan', logs=Path(tmp) / 'session')
            args.logs.mkdir()
            exists.return_value = True
            operations.operate('odoo_db', 'dump', {}, args, 'loan', run)
            operations.operate('odoo_i18n', 'export', {}, args, 'loan', run)
            archive, = args.logs.glob('test_loan_*.zip')
            self.assertTrue(list(args.logs.glob('loan_pot_*.pot')))
            exists.return_value = False
            params = {'archive': str(archive)}
            operations.operate('odoo_db', 'load', params, args, 'loan', run)
            args.logs = Path(tmp) / 'other-session'
            with self.assertRaisesRegex(ValueError, 'Expected a ZIP'):
                operations.operate('odoo_db', 'load', params, args, 'loan', run)

    def test_rehearsal_replays_snapshot_and_invalidates_stale_checks(self):
        with tempfile.TemporaryDirectory() as tmp:
            stubs = {name: MagicMock() for name in (
                'odoo', 'odoo.modules', 'odoo.tests.common', 'odoo.tests.tag_selector', 'previews',
            )}
            with patch.dict(sys.modules, stubs):
                import operations

            database = 'test_loan-upgrade'
            args = SimpleNamespace(database=database, logs=Path(tmp) / 'session-logs')
            args.logs.mkdir()
            scope = {'snapshot': 'a' * 64, 'revision': 'edited'}
            stages = []
            exists = True

            def run(stage, target, *options, **kwargs):
                nonlocal exists
                self.assertEqual(target, database)
                stages.append(stage)
                if stage == 'drop':
                    operations.sql_db.close_db.assert_called_with(database)
                    exists = False
                elif stage in ('install', 'load'):
                    self.assertFalse(exists)
                    exists = True
                    if stage == 'load':
                        self.assertEqual(Path(options[2]).read_bytes(), b'seeded')
                elif stage == 'dump':
                    Path(options[2]).write_bytes(b'seeded')
                elif stage == 'shell':
                    self.assertEqual(kwargs['script'].endswith('env.cr.commit()\n'), 'seed' in kwargs['script'])
                    return 'ok'

            def call(action, code=None):
                params = {'code': code} if code else {}
                selection = {**scope, 'tree': 'baseline'} if action == 'prepare' else scope
                return operations.rehearse(action, params, selection, args, 'loan', run)

            with patch.object(operations.db, 'exist', side_effect=lambda name: exists), \
                    patch.object(operations.sql_db, 'close_db'), patch.object(operations, 'prerequisites'), \
                    patch.object(operations, 'installed'), patch.object(operations, 'versions', return_value='loan=1'):
                with self.assertRaisesRegex(ValueError, 'prepare'):
                    call('upgrade')
                self.assertFalse(stages)
                call('prepare', 'seed()')
                self.assertFalse(list(args.logs.glob('*.lock')))
                self.assertTrue(list(args.logs.glob('*.zip')))
                self.assertEqual(stages, ['drop', 'install', 'shell', 'dump'])
                with self.assertRaisesRegex(ValueError, 'upgrade'):
                    call('check', 'assert True')
                for _ in range(2):
                    stages.clear()
                    call('upgrade')
                    call('check', 'assert True')
                    self.assertEqual(stages, ['drop', 'load', 'upgrade', 'shell'])
                scope['revision'] = 'changed'
                with self.assertRaisesRegex(ValueError, 'upgrade'):
                    call('check', 'assert True')
