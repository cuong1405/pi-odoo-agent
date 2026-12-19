"""Native runner shared by focused operations and final checks."""

import ast
import errno
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from unittest import SkipTest

from odoo import sql_db, tools
from odoo.modules import db
from odoo.tests.common import _find_executable


def check_log(text, database, module, *, tests=True):
    modules = module.split(',')
    pattern = r'\b(?:' + '|'.join(map(re.escape, modules)) + r')\b'
    lines = text.splitlines()
    for i, line in enumerate(lines):
        source = re.search(r' (?:WARNING|ERROR) \S+ odoo\.addons\.(\w+)[.:]', line)
        if source and source[1] not in {*modules, 'test_lint'} and not re.search(r': (?:FAIL|ERROR): |' + pattern, line):
            continue
        if re.search(r' (ERROR|CRITICAL) |^Traceback \(most recent call last\)', line):
            raise ValueError('\n'.join(lines[i:i + 24])[:1800])
        if ' WARNING ' in line and re.search(pattern, line) and not any(
            noise in line for noise in ('collation version mismatch', 'markdown2 is not installed')
        ):
            raise ValueError(line)
    if not tests:
        return ''
    results = [line for line in lines if ' odoo.tests.result:' in line]
    if len(results) != 1 or not re.search(
        rf" INFO {re.escape(database)} odoo\.tests\.result: 0 failed, 0 error\(s\) of [1-9]\d* tests when loading database '{re.escape(database)}'$",
        results[0],
    ):
        raise ValueError(f'Expected one successful nonempty odoo.tests.result for {database}, got {results[:2]}')
    return results[0]


def installed(database, name):
    with sql_db.db_connect(database).cursor() as cr:
        for module in name.split(','):
            cr.execute('SELECT state FROM ir_module_module WHERE name=%s', (module,))
            if cr.fetchone() != ('installed',):
                raise ValueError(f'Install {module} on {database} before running its suite')


def prerequisites(database):
    """Check availability without changing the database during inspection."""
    exists = db.exist(database)
    with sql_db.db_connect(database if exists else tools.config['db_system']).cursor() as cr:
        cr.execute("SELECT name, installed_version FROM pg_available_extensions WHERE name IN ('pg_trgm', 'unaccent')")
        available = dict(cr.fetchall())
        required = {'pg_trgm', 'unaccent'} if tools.config['unaccent'] else {'pg_trgm'}
        if missing := required - available.keys():
            raise ValueError(f'Missing PostgreSQL extensions: {sorted(missing)}')
        if exists and (not db.has_trigram(cr) or (tools.config['unaccent'] and not db.has_unaccent(cr))):
            raise ValueError(f'Check pg_trgm and configured unaccent on {database}')


def free_port(port):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', port or 0))
        return sock.getsockname()[1]


def qa_http_port(port):
    if port is not None:
        return free_port(port)
    try:
        return free_port(tools.config['http_port'])
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        return free_port(None)


def qa_run_env(database, log):
    # Some subcommands do not expose --logfile. Odoo reads these overrides
    # at import, then lets explicit CLI options take precedence.
    return {
        'PGDATABASE': database,
        'ODOO_LOGFILE': str(log),
        'ODOO_SYSLOG': 'False',
        'ODOO_LOG_DB': '',
        'ODOO_LOG_CONFIG': '',
    }


def server_options(params):
    options = [f'--log-handler={rule}' for rule in params.get('log_handler', [])]
    if params.get('log_level'):
        options.append(f'--log-level={params["log_level"]}')
    if 'limit_time_real' in params:
        options.append(f'--limit-time-real={params["limit_time_real"]}')
    return options


def capture_options(params):
    return [f'--{name}={params[name]}' for name in ('screenshots', 'screencasts') if params.get(name)]


def runner(args, module, report, build):
    checkout = Path(tools.config.root_path).parent
    args.logs.mkdir(parents=True, exist_ok=True)
    browser = '/snap/chromium/current/usr/lib/chromium-browser/chrome'
    env = {
        **os.environ, 'PYTHONPATH': os.pathsep.join(map(str, [checkout, build / 'python'])),
        'PYTHONDONTWRITEBYTECODE': '1',
    }
    if Path(browser).is_file() and 'ODOO_BROWSER_BIN' not in env:
        try:
            _find_executable()
        except SkipTest:
            env['ODOO_BROWSER_BIN'] = browser

    def run(stage, database, *options, tags=None, command=(), script=None, env_overrides=None):
        log = args.logs / f'{module.split(",")[0]}_{stage}_{uuid.uuid4().hex}.log'
        entry = [str(checkout / 'odoo-bin')]
        if stage == 'install_lint':
            entry = [str(Path(__file__).with_name('scoped_lint.py')), module]
        if command == ('db',):
            argv = [sys.executable, '-B', *entry, 'db', *options]
        else:
            argv = [sys.executable, '-B', *entry, *command, '-d', database, *options]
        testing = bool(tags) or '--test-file' in options
        if not command or command == ('shell',):
            argv.append(f'--logfile={log}')
        if not command:
            if tools.config['pidfile']:
                argv.append(f'--pidfile={log.with_suffix(".pid")}')
            if testing:
                # Odoo enables tests and stops after init whenever a test selector is set.
                evidence_loggers = [
                    'odoo.tests', *(f'odoo.addons.{name}.tests' for name in module.split(',')),
                    'odoo.addons.test_lint.tests', 'odoo.addons.web.tests', 'odoo.addons.base.tests',
                ]
                argv.extend(
                    f'--log-handler={logger}:INFO' for logger in evidence_loggers
                    if not any(option.startswith(f'--log-handler={logger}:') for option in options)
                )
                argv += [
                    '--http-interface=127.0.0.1', f'--http-port={qa_http_port(args.port)}',
                    f'--db-filter=^{database}$', '--no-database-list',
                ]
                if tools.config['workers']:
                    argv.append('--workers=0')
            else:
                argv.append('--stop-after-init')
        if tags:
            argv += ['--test-tags', tags]
        log.touch(exist_ok=False)
        report.setdefault('logs', []).append(str(log))
        run_env = {**env, **qa_run_env(database, log), **(env_overrides or {})}
        if testing:
            run_env['ODOO_HTTP_ENABLE'] = 'True'
        result = subprocess.run(
            argv, input=script, text=True, check=False, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            env=run_env,
        )
        # Shell output is arbitrary application data, including printed log lines.
        # Check the Odoo log separately and still retain all output for inspection.
        native_log = log.read_text(errors='replace') if stage == 'shell' else None
        if result.stdout:
            with log.open('a') as output:
                output.write(result.stdout)
        text = native_log if native_log is not None else log.read_text(errors='replace')
        try:
            summary = check_log(text, database, module, tests=testing)
        except ValueError as exc:
            raise ValueError(f'{stage} failed ({log})\n{exc}') from exc
        if result.returncode:
            raise ValueError(f'{stage} exit {result.returncode} ({log}): {(result.stdout or text)[-1200:]}')
        count = re.search(r'of (\d+) tests', summary)
        report['checks'].append(f'{stage} {count[1]}' if count else stage)
        report.setdefault('commands', []).append(shlex.join(argv))
        return result.stdout if stage == 'shell' else text

    return run


def executed(text, module):
    starts = re.findall(rf' odoo\.addons\.{module}\.tests\.\S+: Starting (\w+\.\w+) \.\.\.', text)
    skipped = re.findall(rf' odoo\.addons\.{module}\.tests\.\S+: skipped (\w+\.\w+) :', text)
    return set(starts).difference(skipped), skipped


def hoot_result(text):
    result = re.findall(r'\[HOOT\] Passed ([1-9]\d*) tests? \(([1-9]\d*) assertions?', text)
    if not result:
        message = 'No passing Hoot assertions'
        raise ValueError(message)
    return f'Hoot {sum(int(n) for n, _ in result)} tests, {sum(int(n) for _, n in result)} assertions'


def registry_checks(run, targets, registry, report, test_options):
    modules = ','.join(targets)
    paths = {name: Path(manifest.path) for name, (manifest, _) in targets.items()}
    hoot = hoot_modules(paths)
    # The install process scopes native checks to declarations from the selected addons.
    # Test the real task database separately, so lint counts can never satisfy the suite.
    scratch = 'test_pi_' + uuid.uuid4().hex
    db._create_empty_database(scratch)
    try:
        tags = [f'/test_lint:{cls}.{method}' for cls, method in registry]
        required = {f'{cls}.{method}' for cls, method in registry}
        if any(p.suffix == '.xml' and 'static' not in p.relative_to(paths[name]).parts
               for name, (_, changes) in targets.items() for p in changes):
            tags.append('migration/base:TestAllViews.test_views')
            required.add('TestAllViews.test_views')
        if hoot:
            tags.append('/web:HootSuite.test_check_suite')
            required.add('HootSuite.test_check_suite')
        text = run('install_lint', scratch, '-i', f'{modules},test_lint', '--without-demo', *test_options, tags=','.join(tags))
        installed(scratch, modules)
        started = set(re.findall(r': Starting (\w+\.\w+) \.\.\.', text))
        skipped = set(re.findall(r': skipped (\w+\.\w+) :', text))
        if missing := required - (started - skipped):
            raise ValueError(f'Native checks did not run ({report["logs"][-1]}): {sorted(missing)}')
        for module, (manifest, changes) in targets.items():
            if manifest.get('assets'):
                script = Path(__file__).with_name('check_bundles.py').read_text()
                run('assets', scratch, '--no-http', command=('shell',), script=f'module = {module!r}\n' + script)
            if manifest.get('demo'):
                script = Path(__file__).with_name('check_demo.py').read_text()
                run('demo', scratch, '--no-http', command=('shell',), script=f'module = {module!r}\n' + script)
            if any(p.suffix in ('.po', '.pot') for p in changes):
                with tempfile.TemporaryDirectory() as directory:
                    pot = Path(directory) / f'{module}.pot'
                    run('export', scratch, module, '-o', str(pot), command=('i18n', 'export'))
                    if not pot.stat().st_size:
                        raise ValueError(f'Empty translation export for {module}')
    finally:
        db.drop(scratch)


def hoot_modules(paths):
    return {name for name, path in paths.items() if any((path / 'static/tests').rglob('*.test.js'))}


def suite_checks(run, paths, database, report, test_options, *, visual_required=False):
    modules = ','.join(paths)
    hoot = hoot_modules(paths)
    visuals = sorted({
        (module, node.name) for module, addon in paths.items()
        for source in (addon / 'tests').rglob('test_*.py')
        for node in ast.parse(source.read_bytes(), str(source)).body
        if isinstance(node, ast.ClassDef) and re.fullmatch(r'Test\w*Visual', node.name)
    })
    if visual_required and not visuals:
        raise ValueError(f'{modules} needs a Test...Visual class for the UI requirement')
    tags = [f'/{name}' for name in paths]
    tags.extend(f'-/{name}:{cls}' for name, cls in visuals)
    suite = run('suite', database, '-u', modules, *test_options, tags=','.join(tags))
    installed(database, modules)
    for module in paths:
        ran, skipped = executed(suite, module)
        if not ran and module not in hoot:
            raise ValueError(f'No executed test from {module} in the module suite. {report["logs"][-1]}')
        report['checks'].append(f'{module}: {len(ran)} executed')
        if skipped:
            report['checks'].append(f'{module} skipped: {skipped[:10]}')
        if module in hoot:
            web = run('hoot', database, *test_options, tags=f'hoot/{module}')
            report['checks'][-1] = hoot_result(web)

    for module, cls in visuals:
        visual = run('visual', database, '-u', module, *test_options, tags=f'/{module}:{cls}')
        ran, skipped = executed(visual, module)
        if skipped or not any(test.startswith(f'{cls}.') for test in ran):
            raise ValueError(f'{cls}: skipped or no browser tests executed. {report["logs"][-1]}')
        images = re.findall(r'Screenshot in: (.+\.png)$', visual, re.MULTILINE)
        report['screenshots'].extend(image for image in images if Path(image).is_file())


def verify(args, targets, registry, report, build):
    modules = ','.join(targets)
    paths = {name: Path(manifest.path) for name, (manifest, _) in targets.items()}
    if not db.exist(args.database):
        raise ValueError(f'Create and populate {args.database} with odoo_module install and odoo_shell first')
    prerequisites(args.database)
    installed(args.database, modules)
    run = runner(args, modules, report, build)
    test_options = server_options({key: value for key, value in vars(args).items() if value is not None})
    test_options += capture_options(vars(args))
    registry_checks(run, targets, registry, report, test_options)
    suite_checks(run, paths, args.database, report, test_options, visual_required=args.visual)
    # Keep the command list and stage paths off the model's context.
    log = args.logs / f'{next(iter(targets))}_verify_{uuid.uuid4().hex}.json'
    log.write_text(json.dumps(report, indent=2))
    report.pop('commands')
    report.pop('logs')
    report['log'] = str(log)
