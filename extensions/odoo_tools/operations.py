"""Task-scoped Odoo operations, including trusted native shell input."""
import json
import os
import re
import signal
import subprocess
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace

from previews import javascript, plot_distributions, source
from run_odoo import executed, free_port, hoot_result, installed, prerequisites, runner

from odoo import sql_db, tools
from odoo.modules import Manifest, db

CHECKOUT = Path(tools.config.root_path).parent
BUILD = Path(os.environ.get('ODOO_CHECK_TOOLS', CHECKOUT.parent / '.pi-odoo-checks')) / 'current'
# Required and optional fields per action. Reject a misplaced argument before opening a DB.
ACTIONS = {
    'odoo_module': dict.fromkeys(('status', 'list', 'install', 'upgrade', 'preview-install', 'preview-upgrade', 'preview-uninstall'), ''),
    'odoo_lifecycle': dict.fromkeys(('cycle', 'standalone', 'uninstall', 'force-demo'), ''),
    'odoo_js': dict.fromkeys(('lint-all', 'format-all', 'lint-diff', 'format-diff', 'format-staged'), 'base'),
    'odoo_test': 'selector ?mode ?port',
    'odoo_db': {'init': '', 'dump': '', 'drop': '', 'load': 'archive'},
    'odoo_server': {'start': '?port'},
    'odoo_shell': 'code ?user',
    'odoo_mailgate': 'message port',
    'odoo_populate': 'blueprint ?seed',
    'odoo_plot_distributions': '',
    'odoo_duplicate': 'model factor',
    'odoo_neutralize': '',
    'odoo_i18n': {'export': '?language', 'loadlang': 'language', 'import': 'language file'},
    'odoo_cloc': '',
    'odoo_scaffold': '?template',
    'odoo_upgrade_code': 'script',
}


def validate(tool, params):
    spec = ACTIONS.get(tool, {})
    if isinstance(spec, str):
        action, schema = tool.removeprefix('odoo_'), spec.split()
    else:
        action = params.get('action')
        if action not in spec:
            raise ValueError(f'Unsupported operation: {tool} {action}')
        schema = ['action', *spec[action].split()]
    required = {key for key in schema if not key.startswith('?')}
    allowed = {key.lstrip('?') for key in schema}
    if required - params.keys() or params.keys() - allowed:
        raise ValueError(f'{action} expects {" ".join(schema) or "no extra fields"} (? means optional)')
    if 'port' in params and not 1 <= params['port'] <= 65535:
        message = 'Invalid HTTP port'
        raise ValueError(message)
    for field in ('language', 'blueprint', 'model'):
        if field in params and not re.fullmatch(r'[a-zA-Z0-9_][\w.@-]*', params[field]):
            raise ValueError(f'Invalid {field}')
    if tool == 'odoo_shell':
        code = params['code']
        if not isinstance(code, str) or not code.strip() or len(code) > 32000 or '\0' in code:
            message = 'Expected a nonempty Python script up to 32000 characters'
            raise ValueError(message)
    if action == 'scaffold' and params.get('template', 'default') not in ('default', 'theme'):
        msg = 'Expected default or theme'
        raise ValueError(msg)
    if action == 'duplicate' and not 1 <= params['factor'] <= 100:
        message = 'Expected a factor of 1 to 100'
        raise ValueError(message)
    if action == 'test':
        if not re.fullmatch(r'[A-Za-z_]\w*(?:\.test\w*)?', params['selector']):
            message = 'Expected Class, Class.test_method or hoot'
            raise ValueError(message)
        if params.get('mode', 'run') not in ('install', 'upgrade', 'run'):
            message = 'Invalid test mode'
            raise ValueError(message)
    return action


def shell_script(params):
    # Preserve native stdin semantics, including imports and explicit commits.
    if 'user' not in params:
        return params['code']
    return f"""
actor = env.ref({params['user']!r})
if actor._name != 'res.users' or actor.id == 1:
    raise ValueError('Expected a non-superuser res.users XML ID')
env = env(user=actor, su=False, context=actor.with_user(actor).context_get())
self = env.user
exec(compile({params['code']!r}, '<odoo_shell>', 'exec'))
"""


def lifecycle(run, module, database, mode, selector=None):
    options = []
    if mode == 'install':
        options = ['-i', module, '--without-demo']
    else:
        installed(database, module)
        if mode == 'upgrade':
            options = ['-u', module]
    if not selector:
        run(mode, database, *options, '--no-http')
        installed(database, module)
        return f'{module} {mode} succeeded'
    tags = f'hoot/{module}' if selector == 'hoot' else f'/{module}:{selector}'
    text = run('focused', database, *options, tags=tags)
    installed(database, module)
    if selector == 'hoot':
        return hoot_result(text)
    ran, skipped = executed(text, module)
    matching = [name for name in ran if name == selector or name.startswith(selector + '.')]
    if not matching:
        raise ValueError(f'{selector} did not execute in {module}. Check imports, tags and skips.')
    images = re.findall(r'Screenshot in: (.+\.png)$', text, re.M)
    summary = f'{selector}: {len(matching)} executed, {len(skipped)} skipped'
    return '\n'.join([summary, *images])


def lifecycle_checks(run, module, action):
    scratch = 'test_pi_' + uuid.uuid4().hex
    prerequisites(scratch)
    db._create_empty_database(scratch)
    try:
        run('fresh', scratch, '-i', module, '--without-demo', '--no-http')
        installed(scratch, module)
        if action == 'force-demo':
            run(action, scratch, command=('module', 'force-demo'))
        else:
            run(action, scratch, command=('lifecycle',))
        return f'{module} {action} passed on a disposable install'
    finally:
        db.drop(scratch)


def operate(tool, action, p, args, module, run):
    database = args.database
    if tool == 'odoo_lifecycle':
        return lifecycle_checks(run, module, action)
    exists = db.exist(database)
    if tool == 'odoo_db':
        if action in ('init', 'load'):
            if exists:
                raise ValueError(f'{database} already exists')
            prerequisites(database)
            if action == 'load':
                archive = Path(p['archive']).resolve(strict=True)
                if archive.parent != args.logs.resolve() or not re.fullmatch(rf'{database}_[0-9a-f]{{32}}\.zip', archive.name):
                    msg = 'Expected a ZIP from this addon’s odoo_db dump'
                    raise ValueError(msg)
                run('load', database, 'load', database, str(archive), command=('db',))
            else:
                run('init', database, 'init', database, command=('db',))
            prerequisites(database)
        elif not exists:
            raise ValueError(f'{database} does not exist')
        elif action == 'dump':
            archive = args.logs / f'{database}_{uuid.uuid4().hex}.zip'
            run('dump', database, 'dump', database, str(archive), command=('db',))
            if not archive.stat().st_size:
                message = 'Empty backup'
                raise ValueError(message)
            return f'Backup {archive}'
        else:
            run('drop', database, 'drop', database, command=('db',))
        return f'{database} {action} succeeded'

    mode = p.get('mode', 'run') if tool == 'odoo_test' else action
    if not exists and mode not in ('install', 'status'):
        raise ValueError(f'{database} missing. Use odoo_module install first.')
    prerequisites(database)
    if tool == 'odoo_module':
        if action == 'list':
            text = run('list', database, command=('module', 'list'))
            rows = [line for line in text.splitlines() if re.match(r"^\w+ \S+ \S+ '(installed|to )", line)]
            return f'{len(rows)} installed or pending modules\n' + '\n'.join(rows)
        if action == 'status':
            if not exists:
                return f'{database} absent. PostgreSQL prerequisites available.'
            with sql_db.db_connect(database).cursor() as cr:
                cr.execute('SELECT state, latest_version FROM ir_module_module WHERE name=%s', (module,))
                state = cr.fetchone()
            label = ' '.join(filter(None, state)) if state else 'not installed'
            return f'{database} {label}. PostgreSQL prerequisites OK.'
        if action.startswith('preview-'):
            text = run(action, database, module, '--dry-run', command=('module', action.removeprefix('preview-')))
            rows = [line for line in text.splitlines() if re.match(r"^\w+ \S+ \S+ 'to ", line)]
            return '\n'.join(rows[:10]) or 'No pending changes'
        result = lifecycle(run, module, database, action)
        if action == 'install':
            prerequisites(database)
        return result
    if tool == 'odoo_test':
        return lifecycle(run, module, database, mode, p['selector'])

    installed(database, module)
    if tool == 'odoo_shell':
        output = run('shell', database, '--no-http', command=('shell',), script=shell_script(p))
        return output.rstrip() or 'Shell completed without output'
    if tool == 'odoo_mailgate':
        installed(database, 'mail')
        installed(database, 'rpc')
        with sql_db.db_connect(database).cursor() as cr:
            cr.execute("SELECT res_id FROM ir_model_data WHERE module='base' AND name='user_admin' AND model='res.users'")
            if not (admin := cr.fetchone()):
                msg = 'Missing base.user_admin in the QA database'
                raise ValueError(msg)
        run('mailgate', database, '--port', str(args.port), '-u', str(admin[0]),
            command=('mailgate',), script=p['message'])
        return f'Mail gateway accepted the message on {database}. Check routing on the target thread.'
    if tool in ('odoo_populate', 'odoo_duplicate', 'odoo_neutralize'):
        options = []
        if action == 'populate':
            installed(database, 'populate')
            options = ['--blueprint', p['blueprint'], '--seed', str(p.get('seed', 0))]
        elif action == 'duplicate':
            options = ['--models', p['model'], '--factors', str(p['factor'])]
        run(action, database, *options, command=(action,))
        return f'{database} {action} completed'
    if tool == 'odoo_i18n':
        lang = p.get('language')
        command = ('i18n', action)
        if action == 'export':
            output = args.logs / f'{module}_{uuid.uuid4().hex}.{"po" if lang else "pot"}'
            run(action, database, module, '-o', str(output), '-l', lang or 'pot', command=command)
            if not output.stat().st_size:
                message = 'Empty export'
                raise ValueError(message)
            return f'Export {output}'
        if action == 'import':
            file = (args.addon / p['file']).resolve(strict=True)
            if file.parent != args.addon / 'i18n' or file.suffix != '.po':
                message = 'Use an i18n/*.po file inside this addon'
                raise ValueError(message)
            run(action, database, str(file), '-l', lang, command=command)
        else:
            run(action, database, '-l', lang, command=command)
        return f'{action} {lang} completed'
    if tool == 'odoo_server':
        port = free_port(args.port)
        log = args.logs / f'{module}_server_{uuid.uuid4().hex}.log'
        # Replace this process so Pi owns the actual Odoo PID for shutdown.
        sys.stdout.write(json.dumps({'port': port, 'log': str(log)}) + '\n')
        sys.stdout.flush()
        os.execv(sys.executable, [
            sys.executable, '-B', CHECKOUT / 'odoo-bin', '-c', args.config, '-d', database,
            '--db-filter', f'^{database}$', '--no-database-list', '--http-interface=127.0.0.1',
            f'--http-port={port}', '--workers=0', '--max-cron-threads=0', f'--logfile={log}',
        ])
    message = 'Unknown operation'
    raise ValueError(message)


def main(tool, directory, config, logs, payload):
    p = json.loads(payload)
    action = validate(tool, p)
    addon = Path(directory).resolve()
    module = addon.name
    if not re.fullmatch(r'[a-z_][a-z0-9_]{0,57}', module) or module in ('base', 'all') or addon.is_relative_to(CHECKOUT):
        message = 'Expected a custom addon'
        raise ValueError(message)
    args = SimpleNamespace(database=f'test_{module}', config=config, logs=Path(logs), port=p.get('port'), addon=addon)
    args.logs.mkdir(parents=True, exist_ok=True)
    if tool == 'odoo_js':
        return javascript(addon, action, p['base'], args.logs, BUILD)
    if tool == 'odoo_plot_distributions':
        return plot_distributions(addon, args.logs)
    if tool in ('odoo_cloc', 'odoo_scaffold', 'odoo_upgrade_code'):
        return source(addon, action, p, args.logs, config)
    tools.config.parse_config(['-c', config, '-d', args.database], setup_logging=False)
    if tools.config['db_name'] != [args.database] or 'pouet' in (tools.config['db_system'], tools.config['db_template']):
        message = 'Unsafe database configuration'
        raise ValueError(message)
    manifest = Manifest.for_addon(module)
    if not manifest or Path(manifest.path).resolve() != addon:
        raise ValueError(f'{addon} is not the configured addon for {module}')
    report = {'checks': [], 'logs': []}
    run = runner(args, module, report, BUILD)
    try:
        summary = operate(tool, action, p, args, module, run)
    except ValueError as exc:
        if report['logs'] and (log := report['logs'][-1]) not in str(exc):
            raise ValueError(f'{action} failed ({log})\n{exc}') from exc
        raise
    limit = 8000 if tool == 'odoo_shell' else 1600
    if len(summary) > limit:
        summary = summary[:limit] + '… (full output in log)'
    return '\n'.join([summary, *report['logs']])


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        sys.stdout.write(main(*sys.argv[1:]) + '\n')
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
