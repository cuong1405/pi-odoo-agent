"""Task-scoped Odoo operations, including trusted native shell input."""
import fcntl
import json
import os
import py_compile
import re
import signal
import subprocess
import sys
import uuid
from pathlib import Path
from types import SimpleNamespace

from previews import javascript, source
from run_odoo import (
    capture_options,
    executed,
    hoot_result,
    installed,
    prerequisites,
    qa_run_env,
    registry_checks,
    runner,
    server_options,
    suite_checks,
    versions,
)

from odoo import sql_db, tools
from odoo.modules import Manifest, db
from odoo.tests.tag_selector import TagsSelector

CHECKOUT = Path(tools.config.root_path).parent
BUILD = Path(os.environ.get('ODOO_CHECK_TOOLS', CHECKOUT.parent / '.pi-odoo-checks')) / 'current'
# Public action fields shared with Pi. Stop is handled by Pi, and the Git base
# for diff actions comes from the review context, never from the model.
ACTIONS = json.loads(Path(__file__).with_name('actions.json').read_text())
del ACTIONS['odoo_server']['stop']
JS_ACTIONS = tuple(name for name in ACTIONS['odoo_source'] if name.startswith('js-'))
for name in ACTIONS['odoo_source']:
    if name.endswith('-diff'):
        ACTIONS['odoo_source'][name] = 'base'
ACTIONS['odoo_verify'] = 'base ?visual ?port ?screencasts ?screenshots ?log_handler ?log_level ?limit_time_real'
ACTIONS['odoo_test'] = '?selector ?tag ?test_tags ?file ?mode ?screencasts ?screenshots ?debug ?log_handler ?log_level ?limit_time_real'
ACTIONS['odoo_migration'] = {'prepare': 'code', 'upgrade': '', 'check': 'code'}
ACTIONS['odoo_shell'] = 'code ?user ?debug ?log_handler ?log_level'


def many(value):
    if isinstance(value, list):
        if not value:
            msg = 'Expected a nonempty list'
            raise ValueError(msg)
        return value
    return [value]


def flags(params, *keys):
    return ['--' + key.replace('_', '-') for key in keys if params.get(key)]


def debug_options(params):
    return [f'--log-handler={logger}:DEBUG' for logger in many(params['debug'])] if 'debug' in params else []


def scoped_tags(module, specs):
    """Qualify each native spec before Odoo adds an implicit global include."""
    modules = module.split(',')
    scoped = []
    for spec in many(specs):
        match = TagsSelector.filter_spec_re.fullmatch(spec)
        if not match or not spec:
            msg = 'Pass each test tag expression separately'
            raise ValueError(msg)
        sign, tag, path, name, cls, method, params = match.groups()
        if path or (name and name not in modules):
            msg = 'Use selected modules only, or file for a local test file'
            raise ValueError(msg)
        value = ''
        if cls is not None:
            value += ':' + cls
        if method is not None:
            value += '.' + method
        if params is not None:
            if not re.fullmatch(r'[^\[\]\\\r\n]+', params):
                msg = 'Use simple bracketed test parameters'
                raise ValueError(msg)
            value += f'[{params}]'
        for target in [name] if name else modules:
            scoped.append(f'{sign}{tag}/{target}{value}')
    if all(s.startswith('-') for s in scoped):
        scoped[:0] = ['/' + target for target in modules]
    return ','.join(scoped)


def addon_script(addon, name):
    path = addon / name
    if (Path(name).is_absolute() or path.resolve() != path or not path.is_file()
            or path.suffix != '.py' or ',' in str(path)):
        msg = 'Expected a Python file inside the addon'
        raise ValueError(msg)
    return str(path)


def validate(tool, params):
    spec = ACTIONS.get(tool, {})
    if isinstance(spec, str):
        action, schema = tool.removeprefix('odoo_'), spec.split()
    else:
        action = params.get('action')
        if action not in spec:
            raise ValueError(f'Unsupported operation: {tool} {action}')
        schema = ['action', *spec[action].split()]
    if tool == 'odoo_test' and params.get('mode') == 'registry':
        schema.append('base')
    if tool == 'odoo_test' and params.get('mode') == 'suite':
        schema.append('?visual')
    required = {key for key in schema if not key.startswith('?') and '|' not in key}
    allowed = {key for field in schema for key in field.lstrip('?').split('|')}
    for field in schema:
        if '|' in field and len(params.keys() & set(field.split('|'))) != 1:
            raise ValueError(f'{tool} {action} requires exactly one of {field}')
    if missing := required - params.keys():
        raise ValueError(f'{tool} {action} requires {", ".join(sorted(missing))}')
    if extra := params.keys() - allowed:
        raise ValueError(f'{tool} {action}: omit {", ".join(sorted(extra))}')
    if 'port' in params and not 1 <= params['port'] <= 65535:
        message = 'Invalid HTTP port'
        raise ValueError(message)
    if 'max_cron_threads' in params and (type(params['max_cron_threads']) is not int or params['max_cron_threads'] < 0):
        msg = 'Expected a nonnegative cron thread count'
        raise ValueError(msg)
    if 'limit_time_real' in params and (type(params['limit_time_real']) is not int or params['limit_time_real'] < 0):
        message = 'Use a nonnegative limit_time_real.'
        raise ValueError(message)
    if 'debug' in params and any(not re.fullmatch(r'[a-zA-Z_]\w*(?:\.\w+)*', name) for name in many(params['debug'])):
        msg = 'Expected logger names such as odoo.http or odoo.sql_db'
        raise ValueError(msg)
    if 'language' in params or 'load_language' in params:
        languages = params.get('language', params.get('load_language'))
        if any(not re.fullmatch(r'[a-z]{2,3}([_@][A-Za-z0-9]+)*', lang) for lang in many(languages)):
            msg = 'Invalid language'
            raise ValueError(msg)
        if action in ('init', 'import') and not isinstance(params['language'], str):
            msg = 'Expected a single language'
            raise ValueError(msg)
    if 'country' in params and not re.fullmatch(r'[A-Z]{2}', params['country']):
        msg = 'Expected a two-letter country code'
        raise ValueError(msg)
    if action == 'dump' and (params.get('format', 'zip') not in ('zip', 'dump')
                             or (params.get('no_filestore') and params.get('format') == 'dump')):
        msg = 'Use zip (optional no_filestore) or dump'
        raise ValueError(msg)
    if action == 'export':
        fmt = params.get('format')
        if fmt not in (None, 'po', 'pot', 'csv', 'tgz') or (fmt == 'csv' and 'pot' in many(params.get('language', 'pot'))):
            msg = 'Use po, pot, tgz or csv with a language'
            raise ValueError(msg)
    if action == 'import' and any(not re.fullmatch(r'i18n/[A-Za-z0-9_@.-]+\.(po|csv)', name) for name in many(params['file'])):
        msg = 'Expected addon catalogs under i18n/'
        raise ValueError(msg)
    if action == 'start' and 'dev' in params and (
        not params['dev'] or set(params['dev']) - {'access', 'qweb', 'reload', 'xml', 'replica', 'all'}
    ):
        msg = 'Invalid developer features'
        raise ValueError(msg)
    if action == 'uninstall' and params.get('dry_run') and 'disposable' in params:
        msg = 'dry_run previews the task database. Omit disposable.'
        raise ValueError(msg)
    if tool == 'odoo_module' and (params.get('dry_run') or params.get('outdated')) and (
        params.keys() - {'action', 'dry_run', 'outdated', 'log_level', 'log_handler'}
    ):
        msg = 'dry_run and outdated use the module CLI and cannot take server options'
        raise ValueError(msg)
    if action == 'upgrade_code':
        if 'script' in params and not re.fullmatch(r'[A-Za-z0-9_.-]+\.py', params['script']):
            msg = 'Expected a script filename'
            raise ValueError(msg)
        if 'to' in params and 'from' not in params:
            msg = 'Choose script or from with optional to'
            raise ValueError(msg)
        if any(not re.fullmatch(r'[0-9]+(?:\.[0-9]+)*', params[key]) for key in ('from', 'to') if key in params):
            msg = 'Expected a numeric Odoo version'
            raise ValueError(msg)
        glob = Path(params.get('glob', '**/*'))
        if glob.is_absolute() or '..' in glob.parts or not glob.parts:
            msg = 'Expected a glob within the preview'
            raise ValueError(msg)
    if tool == 'odoo_shell' or (tool == 'odoo_migration' and action != 'upgrade'):
        code = params['code']
        if not isinstance(code, str) or not code.strip() or len(code) > 32000 or '\0' in code:
            message = 'Expected a nonempty Python script up to 32000 characters'
            raise ValueError(message)
    if action == 'scaffold' and params.get('template', 'default') not in ('default', 'theme'):
        msg = 'Expected default or theme'
        raise ValueError(msg)
    if action == 'duplicate':
        models, factors = many(params['models']), many(params['factors'])
        if any(not re.fullmatch(r'[a-z][a-z0-9_.]*', model) for model in models):
            msg_0 = 'Invalid model name'
            raise ValueError(msg_0)
        if len(factors) > len(models) or any(type(n) is not int or n < 1 for n in factors):
            msg_0 = 'Provide positive factors for the selected models'
            raise ValueError(msg_0)
        if len(params.get('sep', '_')) != 1:
            msg_0 = 'Expected one separator character'
            raise ValueError(msg_0)
    if action == 'generate':
        jobs = params.get('jobs', 1)
        if not params['blueprint'].strip() or params.get('scale', 1) <= 0 or (jobs != 'auto' and (type(jobs) is not int or jobs < 1)):
            msg_0 = 'Expected a blueprint, positive scale and positive jobs or auto'
            raise ValueError(msg_0)
        if 'seed' in params and type(params['seed']) is not int:
            msg_0 = 'Expected an integer seed'
            raise ValueError(msg_0)
    if action == 'resume' and 'session' in params and (type(params['session']) is not int or params['session'] < 1):
        msg_0 = 'Expected a positive session ID'
        raise ValueError(msg_0)
    if action in ('verify', 'test'):
        for key in ('screenshots', 'screencasts'):
            if key in params and not Path(params[key]).is_absolute():
                raise ValueError(f'Expected an absolute {key} directory.')
    if action == 'test':
        if params.get('mode') == 'standalone':
            if params.keys() - {'mode', 'tag', 'log_handler', 'log_level'} or not params.get('tag', 'all').strip():
                msg_0 = 'Standalone tests accept only a tag and logging options'
                raise ValueError(msg_0)
            return action
        if params.get('mode') in ('registry', 'suite') and params.keys() & {'file', 'selector', 'tag', 'test_tags'}:
            message = 'Registry and suite modes run without test filters'
            raise ValueError(message)
        if ('file' in params or 'test_tags' in params) and len(params.keys() & {'file', 'test_tags', 'selector', 'tag'}) > 1:
            msg_0 = 'Choose file, test_tags, or selector with optional tag'
            raise ValueError(msg_0)
        if 'file' in params and not re.fullmatch(r'tests/(?:\w+/)*\w+\.py', params['file']):
            msg_0 = 'Use a Python file under tests/'
            raise ValueError(msg_0)
        if 'tag' in params and (params.get('selector') == 'hoot' or not re.fullmatch(r'\*|\w+', params['tag'])):
            msg_0 = 'Expected a Python test tag or *'
            raise ValueError(msg_0)
        if 'selector' in params and not re.fullmatch(r'[A-Za-z_]\w*(?:\.test\w*)?', params['selector']):
            message = 'Expected Class, Class.test_method or hoot'
            raise ValueError(message)
        if params.get('mode', 'run') not in ('install', 'upgrade', 'run', 'registry', 'suite'):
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


def lifecycle(run, module, database, mode, selector=None, tag=None, *, params=None, args=None):
    params = params or {}
    options = [*debug_options(params), *server_options(params)]
    if mode == 'install':
        options.extend(['-i', module])
        if 'with_demo' in params:
            options.append('--with-demo' if params['with_demo'] else '--without-demo')
    else:
        installed(database, module)
        if mode == 'upgrade':
            options.extend(['-u', module])
        elif mode == 'reinit':
            options.extend(['--reinit', module])
    if selector is None and tag is None:
        options.extend(flags(params, 'skip_auto_install', 'i18n_overwrite'))
        if 'load_language' in params:
            options.append('--load-language=' + ','.join(many(params['load_language'])))
        if 'pre_upgrade_scripts' in params:
            scripts = [addon_script(args.addon, path) for path in many(params['pre_upgrade_scripts'])]
            options.append('--pre-upgrade-scripts=' + ','.join(scripts))
        overrides = {'ODOO_SKIP_AUTO_INSTALL': 'False'} if params.get('skip_auto_install') is False else {}
        run_kwargs = {'env_overrides': overrides} if overrides else {}
        run(mode, database, *options, '--no-http', **run_kwargs)
        installed(database, module)
        return f'{module} {mode} succeeded'
    modules = module.split(',')
    prefix = 'hoot' if selector == 'hoot' else tag or ''
    suffix = f':{selector}' if selector and selector != 'hoot' else ''
    tags = ','.join(f'{prefix}/{name}{suffix}' for name in modules)
    if 'file' in params:
        path = addon_script(args.addon, params['file'])
        if not re.fullmatch(r'/[\w/.-]+\.py', path):
            msg = 'The test file path must match Odoo’s tag parser'
            raise ValueError(msg)
        options.extend(['--test-file', path])
        tags = None
    elif 'test_tags' in params:
        tags = scoped_tags(module, params['test_tags'])
    options.extend(capture_options(params))
    text = run('focused', database, *options, tags=tags)
    installed(database, module)
    if selector == 'hoot' or tags == ','.join('hoot/' + name for name in modules):
        summary = hoot_result(text)
    else:
        matching = []
        skipped = []
        for target in modules:
            ran, omitted = executed(text, target)
            skipped.extend(omitted)
            matching.extend(name for name in ran if not selector or name == selector or name.startswith(selector + '.'))
        selector = selector or params.get('file') or tags
        if not matching:
            raise ValueError(f'{selector} did not execute in {module}. Check imports, tags and skips.')
        summary = f'{selector}: {len(matching)} executed, {len(skipped)} skipped'
    captures = re.findall(r'(?:Screenshot|Screencast(?: frames)?) in: (.+)$', text, re.MULTILINE)
    return '\n'.join([summary, *captures])


def lifecycle_checks(run, module, action, tag=None):
    modules = module.split(',')
    scratch = 'test_pi_' + uuid.uuid4().hex
    prerequisites(scratch)
    db._create_empty_database(scratch)
    try:
        run('fresh', scratch, '-i', module, '--no-http')
        installed(scratch, module)
        if action == 'standalone':
            return '\n'.join(run_standalone(run, scratch, name, tag) for name in modules)
        options = modules if action == 'uninstall' else []
        run(action, scratch, *options, command=('module', action))
        return f'{module} {action} passed on a disposable install'
    finally:
        db.drop(scratch)


def run_standalone(run, database, module, tag):
    # A separate process avoids sharing registries with the populated QA DB.
    script = Path(__file__).with_name('lifecycle.py').read_text()
    output = run('standalone', database, '--no-http', command=('shell',),
                 script=f'module = {module!r}\ntag = {tag!r}\n' + script)
    if not (result := re.search(r'^Standalone tests passed: [1-9]\d*$', output, re.MULTILINE)):
        raise ValueError(f'No completed standalone tests for {module}')
    return result[0]


def dump_database(args, run, p):
    database = args.database
    fmt = p.get('format', 'zip')
    archive = args.logs / f'{database}_{uuid.uuid4().hex}.{fmt}'
    options = ['--format', fmt] if 'format' in p else []
    run('dump', database, 'dump', database, str(archive), *options, *flags(p, 'no_filestore'), command=('db',))
    if not archive.stat().st_size:
        message = 'Empty backup'
        raise ValueError(message)
    return archive


def rehearse(action, params, scope, args, module, run):
    database = args.database
    if not database.endswith('-upgrade') or ('tree' in scope) != (action == 'prepare'):
        message = 'Invalid migration target or source revision'
        raise ValueError(message)
    snapshot = scope['snapshot']
    if not re.fullmatch(r'[0-9a-f]{64}', snapshot):
        message = 'Invalid snapshot identity'
        raise ValueError(message)
    archive = args.logs / f'{database}_{snapshot[:32]}.zip'
    # One database per task addon. Serialize replacements across Pi sessions.
    marker = args.logs / f'{database}.upgraded'
    with (args.logs / f'{database}.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError(f'{database} is busy. Retry after the active rehearsal.') from exc
        revision = f"{snapshot} {scope['revision']}"
        if action == 'check':
            if not marker.is_file() or marker.read_text() != revision or not db.exist(database):
                message = 'Run upgrade with the current code before check.'
                raise ValueError(message)
            output = operate('odoo_shell', 'shell', params, args, module, run)
            return f'{database} checked {versions(database, module)}\n{output}'

        if action == 'upgrade' and not archive.is_file():
            message = 'Run prepare with these addons and the pinned task base first.'
            raise ValueError(message)
        marker.unlink(missing_ok=True)
        if action == 'prepare':
            archive.unlink(missing_ok=True)
        if db.exist(database):
            operate('odoo_db', 'drop', {}, args, module, run)
        if action == 'prepare':
            operate('odoo_module', 'install', {}, args, module, run)
            seed = {'code': params['code'] + '\nenv.cr.commit()\n'}
            output = operate('odoo_shell', 'shell', seed, args, module, run)
            dump_database(args, run, {'format': 'zip'}).replace(archive)
            return f'{database} prepared {versions(database, module)}\n{output}'

        operate('odoo_db', 'load', {'archive': str(archive)}, args, module, run)
        result = operate('odoo_module', 'upgrade', {}, args, module, run)
        marker.write_text(revision)
        return result


def operate(tool, action, p, args, module, run):
    database = args.database
    # The server accepts comma-separated names. Subcommands take separate positional arguments.
    modules = module.split(',')
    if tool == 'odoo_test' and p.get('mode') == 'standalone':
        return lifecycle_checks(run, module, 'standalone', p.get('tag'))
    if tool == 'odoo_module' and action in ('uninstall', 'force-demo') and p.get('disposable', True) and not p.get('dry_run'):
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
                run('load', database, 'load', database, str(archive), *flags(p, 'neutralize', 'move'), command=('db',))
            else:
                # The db init parser defaults its flag to false independently
                # of the Odoo config.
                options = ['--with-demo'] if p.get('with_demo', tools.config['with_demo']) else []
                for key in ('language', 'country'):
                    if key in p:
                        options.extend(['--' + key, p[key]])
                run('init', database, 'init', database, *options, command=('db',))
            prerequisites(database)
        elif not exists:
            raise ValueError(f'{database} does not exist')
        elif action == 'dump':
            return f'Backup {dump_database(args, run, p)}'
        elif action == 'neutralize':
            output = run(action, database, *flags(p, 'stdout'), command=('neutralize',))
            if p.get('stdout'):
                return output
        elif action == 'drop':
            # db.exist() pooled a connection. The CLI drops the DB in a child process.
            sql_db.close_db(database)
            run('drop', database, 'drop', database, command=('db',))
        return f'{database} {action} succeeded'

    mode = p.get('mode', 'run') if tool == 'odoo_test' else action
    if not exists and (mode not in ('install', 'status') or p.get('dry_run')):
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
                rows = []
                for name in modules:
                    cr.execute('SELECT state, latest_version FROM ir_module_module WHERE name=%s', (name,))
                    state = cr.fetchone()
                    label = ' '.join(filter(None, state)) if state else 'not installed'
                    rows.append(f'{name}: {label}')
            return '\n'.join([f'{database} PostgreSQL prerequisites OK.', *rows])
        if p.get('dry_run'):
            text = run(action, database, *modules, '--dry-run', *flags(p, 'outdated'), command=('module', action))
            rows = [line for line in text.splitlines() if re.match(r"^\w+ \S+ \S+ 'to ", line)]
            return '\n'.join(rows) or 'No pending changes'
        if not exists or action == 'reinit' or p.keys() & {'with_demo', 'skip_auto_install', 'load_language',
                                                          'i18n_overwrite', 'pre_upgrade_scripts'}:
            if exists and p.get('with_demo'):
                msg_0 = 'with_demo requires a fresh DB. Use force-demo to load demo on an existing DB.'
                raise ValueError(msg_0)
            result = lifecycle(run, module, database, action, params=p, args=args)
            prerequisites(database)
            return result
        if action != 'install':
            installed(database, module)
        options = [] if action == 'force-demo' else modules
        run(action, database, *options, *flags(p, 'outdated'), command=('module', action))
        if action in ('install', 'upgrade'):
            installed(database, module)
        return f'{module} {action} completed on {database}'
    if tool == 'odoo_test':
        return lifecycle(run, module, database, mode, p.get('selector'), p.get('tag', ''), params=p, args=args)

    installed(database, module)
    if tool == 'odoo_shell':
        output = run('shell', database, '--no-http', *debug_options(p), *server_options(p),
                     command=('shell',), script=shell_script(p))
        return output.rstrip() or 'Shell completed without output'
    if tool == 'odoo_populate':
        if action == 'prepare':
            with sql_db.db_connect(database).cursor() as cr:
                cr.execute("SELECT state FROM ir_module_module WHERE name='populate'")
                operation = 'upgrade' if cr.fetchone() == ('installed',) else 'install'
            run(action, database, 'populate', command=('module', operation))
            installed(database, 'populate')
            return f'{database} populate {operation} completed'
        if action == 'duplicate':
            options = ['--models', ','.join(many(p['models'])), '--factors', ','.join(map(str, many(p['factors'])))]
            if 'sep' in p:
                options.append('--sep=' + p['sep'])
            run(action, database, *options, command=('duplicate',))
        else:
            installed(database, 'populate')
            options = flags(p, 'profile')
            if action == 'resume':
                options.append('--resume')
                if 'session' in p:
                    options.append(str(p['session']))
            else:
                options.append('--blueprint=' + p['blueprint'])
                for key in ('seed', 'scale', 'jobs'):
                    if key in p:
                        options.extend(['--' + key, str(p[key])])
            output = run(action, database, *options, command=('populate',))
            # An interrupted native populate run can exit with code zero.
            if 'Populate interrupted by user' in output:
                msg_0 = 'Populate interrupted. Resume the unfinished session.'
                raise ValueError(msg_0)
            if session := re.search(r'(?:Created|Resuming) populate session (\d+)', output):
                return f'{database} {action} completed, session {session[1]}'
        return f'{database} {action} completed'
    if tool == 'odoo_i18n':
        languages = many(p.get('language', 'pot'))
        command = ('i18n', action)
        if action == 'export':
            # Native multi-language export without -o writes into addon sources.
            outputs = []
            for lang in languages:
                fmt = p.get('format', 'pot' if lang == 'pot' else 'po')
                output = args.logs / f'{modules[0]}_{lang}_{uuid.uuid4().hex}.{fmt}'
                run(action, database, *modules, '-o', str(output), '-l', lang, command=command)
                if not output.stat().st_size:
                    raise ValueError(f'Empty export for {lang}')
                outputs.append(f'Export {output}')
            return '\n'.join(outputs)
        if action == 'import':
            files = [(args.addon / name).resolve(strict=True) for name in many(p['file'])]
            if any(file.parent != args.addon / 'i18n' or file.suffix not in ('.po', '.csv') for file in files):
                msg_0 = 'Use i18n/*.po or *.csv files inside this addon'
                raise ValueError(msg_0)
            run(action, database, *map(str, files), '-l', *languages, *flags(p, 'overwrite'), command=command)
        else:
            run(action, database, '-l', *languages, command=command)
        return f'{action} {", ".join(languages)} completed'
    if tool == 'odoo_server':
        log = args.logs / f'{modules[0]}_server_{uuid.uuid4().hex}.log'
        # Replace this process so Pi owns the actual Odoo PID for shutdown.
        sys.stdout.write(json.dumps({'log': str(log)}) + '\n')
        sys.stdout.flush()
        dev = ['--dev=' + ','.join(p['dev'])] if 'dev' in p else []
        cron = [f'--max-cron-threads={p["max_cron_threads"]}'] if 'max_cron_threads' in p else []
        pidfile = [f'--pidfile={log.with_suffix(".pid")}'] if tools.config['pidfile'] else []
        workers = ['--workers=0'] if tools.config['workers'] else []
        # Keep the bound address visible even under --log-level=warn.
        logging = debug_options(p) + server_options(p)
        level = 'DEBUG' if '--log-handler=odoo.service.server:DEBUG' in logging else 'INFO'
        os.execve(sys.executable, [
            sys.executable, '-B', CHECKOUT / 'odoo-bin', '-d', database,
            '--db-filter', f'^{database}$', '--no-database-list', '--http-interface=127.0.0.1',
            '--http-port=0', f'--logfile={log}', *workers, *pidfile, *dev, *cron,
            *logging, f'--log-handler=odoo.service.server:{level}',
        ], {**os.environ, **qa_run_env(database, log), 'ODOO_HTTP_ENABLE': 'True'})
    message = 'Unknown operation'
    raise ValueError(message)


def main(tool, selection, logs, payload):
    p = json.loads(payload)
    action = validate(tool, p)
    scope = json.loads(selection)
    addons = [Path(directory).resolve() for directory in scope['addons']]
    database = scope['database']
    if (len(database) > 63 or not re.fullmatch(r'test_[a-z_][a-z0-9_]*(?:(?:-[a-f0-9]{12})?-upgrade)?', database)
            or database.removesuffix('-upgrade') in ('test_base', 'test_all')):
        message = 'Expected a task QA database'
        raise ValueError(message)
    for addon in addons:
        if not re.fullmatch(r'[a-z_][a-z0-9_]{0,57}', addon.name) or addon.name in ('base', 'all') or addon.is_relative_to(CHECKOUT):
            message = 'Expected a custom addon'
            raise ValueError(message)
    if tool == 'odoo_verify' and database != f'test_{addons[0].name}':
        raise ValueError('Verification requires the first addon QA database')
    args = SimpleNamespace(database=database, logs=Path(logs), port=p.get('port', 0), addon=addons[0])
    args.logs.mkdir(parents=True, exist_ok=True)
    if action == 'check-diff' or action.startswith('python-'):
        # Avoid importing the native lint test suite for unrelated operations.
        import check_addon  # noqa: PLC0415

        if action.startswith('python-format-'):
            return check_addon.python_format(addons, p.get('base'))
        check_addon.static_addon_paths()
        if action == 'check-diff':
            check_addon.check_targets(addons, p['base'], static=True)
            return 'Static checks passed'
        return '\n'.join(check_addon.python_lint(addon, p.get('base')) for addon in addons)
    if action in JS_ACTIONS:
        return '\n'.join(javascript(addon, action, p.get('base'), args.logs, BUILD) for addon in addons)
    if tool == 'odoo_source':
        return '\n'.join(source(addon, action, p, args.logs) for addon in addons)
    if 'tree' in scope:
        if not database.endswith('-upgrade'):
            raise ValueError('Historical code requires the upgrade database')
        root, tree = Path(scope['root']), Path(scope['tree'])
        # Odoo already expanded config globs at import. Remap sibling roots too,
        # before parse_config initializes the addon namespace and before spawning.
        paths = [addon.parent for addon in addons]
        for entry in tools.config['addons_path']:
            directory = Path(entry).resolve()
            if directory.is_relative_to(root):
                directory = tree / directory.relative_to(root)
            if directory.is_dir():
                paths.append(directory)
        os.environ['ODOO_ADDONS_PATH'] = ','.join(map(str, dict.fromkeys(paths)))
    tools.config.parse_config(['-d', args.database], setup_logging=False)
    if tools.config['db_name'] != [args.database]:
        message = 'Unsafe database configuration'
        raise ValueError(message)
    for addon in addons:
        manifest = Manifest.for_addon(addon.name)
        if not manifest or Path(manifest.path).resolve() != addon:
            raise ValueError(f'Odoo resolved {addon.name} to {manifest and manifest.path}, expected {addon}. '
                             f'Check addons_path in {tools.config["config"]}.')
    module = ','.join(addon.name for addon in addons)
    args.logging = {}
    if 'log_level' in p:
        args.logging['ODOO_LOG_LEVEL'] = p['log_level']
    if 'log_handler' in p:
        args.logging['ODOO_LOG_HANDLER'] = ','.join(p['log_handler'])
    report = {'checks': [], 'logs': [], 'screenshots': [], 'evidence': []}
    run = runner(args, module, report, BUILD)
    try:
        verify = tool == 'odoo_verify'
        registry = verify or (tool == 'odoo_test' and p.get('mode') == 'registry')
        suite = verify or (tool == 'odoo_test' and p.get('mode') == 'suite')
        if registry or suite:
            options = debug_options(p) + server_options(p) + capture_options(p)
            if registry:
                from check_addon import check_targets, registry_cases  # noqa: PLC0415

                targets = check_targets(addons, p['base'], static=verify)
                if verify:
                    report['checks'].append('static checks passed')
            if suite:
                if not db.exist(database):
                    raise ValueError(f'{database} missing. Use odoo_module install first.')
                prerequisites(database)
                installed(database, module)
            if registry:
                registry_checks(run, targets, registry_cases(), report, options)
            if suite:
                paths = {addon.name: addon for addon in addons}
                suite_checks(run, paths, database, report, options, visual_required=p.get('visual', False))
            if verify:
                log = args.logs / f'{addons[0].name}_verify_{uuid.uuid4().hex}.json'
                report['module'] = module
                log.write_text(json.dumps(report, indent=2))
                return json.dumps({'module': module, 'checks': report['checks'],
                                   'screenshots': report['screenshots'], 'log': str(log),
                                   'logs': report['logs'], 'evidence': report['evidence']})
            return '\n'.join([*report['checks'], *report['screenshots'], *report['evidence'], *report['logs']])
        if tool == 'odoo_migration':
            summary = rehearse(action, p, scope, args, module, run)
        else:
            summary = operate(tool, action, p, args, module, run)
    except ValueError as exc:
        if report['logs'] and (log := report['logs'][-1]) not in str(exc):
            raise ValueError(f'{action} failed ({log})\n{exc}') from exc
        raise
    limit = 8000 if tool in ('odoo_shell', 'odoo_migration') else 1600
    if len(summary) > limit:
        summary = summary[:limit] + '… (full output in log)'
    return '\n'.join([summary, *report['evidence'], *report['logs']])


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        sys.stdout.write(main(*sys.argv[1:]) + '\n')
    except (ValueError, OSError, py_compile.PyCompileError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
