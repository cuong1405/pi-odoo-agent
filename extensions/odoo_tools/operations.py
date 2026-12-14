"""Task-scoped Odoo operations. The caller supplies data, never arbitrary argv or Python."""
import ast
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from types import SimpleNamespace

from run_odoo import executed, free_port, hoot_result, installed, prerequisites, runner

from odoo import sql_db, tools
from odoo.modules import Manifest, db

CHECKOUT = Path(tools.config.root_path).parent
BUILD = Path(os.environ.get('ODOO_CHECK_TOOLS', CHECKOUT.parent / '.pi-odoo-checks')) / 'current'
# Required and optional fields per action. Reject a misplaced argument before opening a DB.
ACTIONS = {
    'odoo_module': dict.fromkeys(('status', 'install', 'upgrade', 'preview-install', 'preview-upgrade', 'preview-uninstall'), ''),
    'odoo_test': {'test': 'selector ?mode ?port'},
    'odoo_db': dict.fromkeys(('init', 'dump', 'drop'), ''),
    'odoo_server': {'start': '?port'},
    'odoo_shell': {'read': 'model fields ?user ?domain ?limit', 'count': 'model ?user ?domain', 'create': 'model values ?user'},
    'odoo_data': {'populate': 'blueprint ?seed', 'duplicate': 'model factor', 'neutralize': ''},
    'odoo_i18n': {'export': '?language', 'loadlang': 'language', 'import': 'language file'},
    'odoo_source': {'cloc': '', 'scaffold': '', 'upgrade_code': 'script'},
}


def validate(tool, params):
    action = 'test' if tool == 'odoo_test' else params.get('action')
    if action not in ACTIONS.get(tool, {}):
        raise ValueError(f'Unsupported operation: {tool} {action}')
    schema = ACTIONS[tool][action].split()
    required = {key for key in schema if not key.startswith('?')}
    allowed = {key.lstrip('?') for key in schema}
    if tool != 'odoo_test':
        allowed.add('action')
    if required - params.keys() or params.keys() - allowed:
        raise ValueError(f'{action} expects {" ".join(schema) or "no extra fields"} (? means optional)')
    if 'port' in params and not 1 <= params['port'] <= 65535:
        message = 'Invalid HTTP port'
        raise ValueError(message)
    for field in ('language', 'blueprint', 'model'):
        if field in params and not re.fullmatch(r'[a-zA-Z0-9_][\w.@-]*', params[field]):
            raise ValueError(f'Invalid {field}')
    if tool == 'odoo_shell':
        if action == 'read' and (not 1 <= len(params['fields']) <= 20 or not 1 <= params.get('limit', 5) <= 20):
            message = 'Read needs 1 to 20 named fields and a limit of 1 to 20'
            raise ValueError(message)
        if action == 'create' and (not isinstance(params['values'], dict) or not params['values']):
            message = 'Create needs one nonempty values object'
            raise ValueError(message)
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


def source(addon, action, params, logs):
    """Never write to the checkout. Isolate even scripts that use FileManager.get_file."""
    if action == 'cloc':
        output = subprocess.check_output([sys.executable, '-B', CHECKOUT / 'odoo-bin', 'cloc', '-p', addon], text=True)
        lines, other, code = output.rstrip().splitlines()[-1].split()
        return f'{addon.name} {lines} lines, {code} code, {other} other'
    if action == 'scaffold' and addon.exists():
        message = 'Scaffold needs an unused addon path'
        raise ValueError(message)
    if action == 'upgrade_code':
        script = params['script']
        directory = CHECKOUT / 'odoo/upgrade_code'
        if not re.fullmatch(r'[\w.-]+\.py', script) or (directory / script).resolve().parent != directory:
            message = 'Expected an upgrade_code filename'
            raise ValueError(message)
        tree = ast.parse((directory / script).read_bytes())
        if not any(isinstance(node, ast.FunctionDef) and node.name == 'upgrade' for node in tree.body):
            message = 'Script has no upgrade entry point'
            raise ValueError(message)
    preview = Path(tempfile.mkdtemp(dir=logs, prefix=f'{addon.name}_{action}_'))
    if action == 'scaffold':
        subprocess.run([sys.executable, '-B', CHECKOUT / 'odoo-bin', 'scaffold', addon.name, preview],
                       check=True, stdout=subprocess.DEVNULL)
        return f'Scaffold preview {preview / addon.name}'
    # Standalone upgrade_code honors only --addons-path. odoo-bin adds Community too.
    shutil.copytree(addon, preview / addon.name, ignore=shutil.ignore_patterns('.git', '__pycache__'), symlinks=True)
    if any(path.is_symlink() for path in preview.rglob('*')):
        message = 'Cannot migrate a symlinked addon'
        raise ValueError(message)
    result = subprocess.run([
        sys.executable, '-B', CHECKOUT / 'odoo/cli/upgrade_code.py',
        '--addons-path', preview, '--script', directory / script,
    ], cwd=preview, capture_output=True, text=True, check=False)
    # Native exit 1 also means a successful rewrite. A traceback is never success.
    changed = re.findall(r'^(?:updated|deleted): .+', result.stdout, re.M)
    if result.returncode != int(bool(changed)) or 'Traceback' in result.stderr:
        raise ValueError(result.stderr[-900:] or 'Migration failed')
    (preview / 'changes.log').write_text(result.stdout + result.stderr)
    return f'{len(changed)} files changed in preview {preview}'


def shell_script(params):
    # The native shell starts as superuser. Switch actor before any requested operation.
    return f'p = {params!r}\n' + """
import json
actor = env.ref(p.get('user', 'base.user_admin'))
if actor._name != 'res.users' or actor.id == 1:
    message = 'Expected a non-superuser res.users XML ID'
    raise ValueError(message)
records = env[p['model']].with_user(actor)
if p['action'] == 'create':
    result = records.create(p['values']).id
    env.cr.commit()
elif p['action'] == 'count':
    result = records.search_count(p.get('domain', []))
else:
    result = records.search_read(p.get('domain', []), p['fields'], limit=p.get('limit', 5))
print('PI_RESULT ' + json.dumps(result, default=str, ensure_ascii=False))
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


def operate(tool, action, p, args, module, run):
    database = args.database
    exists = db.exist(database)
    if tool == 'odoo_db':
        if action == 'init':
            if exists:
                raise ValueError(f'{database} already exists')
            prerequisites(database)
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
        text = run('orm', database, '--no-http', command=('shell',), script=shell_script(p))
        result = next(line[10:] for line in reversed(text.splitlines()) if line.startswith('PI_RESULT '))
        return f'{action} {p["model"]} {result}'
    if tool == 'odoo_data':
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
    if tool == 'odoo_source':
        return source(addon, action, p, args.logs)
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
    if len(summary) > 1600:
        summary = summary[:1599] + '…'
    return '\n'.join([summary, *report['logs']])


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        sys.stdout.write(main(*sys.argv[1:]) + '\n')
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
