"""Execute the final Odoo checks. Only the generated scratch database is disposable."""

import ast
import os
import re
import shlex
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

from odoo import sql_db, tools
from odoo.modules import db


def check_log(text, database, module, *, tests=True):
    lines = text.splitlines()
    for i, line in enumerate(lines):
        source = re.search(r' (?:WARNING|ERROR) \S+ odoo\.addons\.(\w+)[.:]', line)
        if source and source[1] not in {module, 'test_lint'} and not re.search(r': (?:FAIL|ERROR): |\b' + re.escape(module) + r'\b', line):
            continue
        if re.search(r' (ERROR|CRITICAL) |^Traceback \(most recent call last\)', line):
            raise ValueError('\n'.join(lines[i:i + 24])[:1800])
        if ' WARNING ' in line and re.search(rf'\b{re.escape(module)}\b', line) and not any(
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
        cr.execute('SELECT state FROM ir_module_module WHERE name=%s', (name,))
        if cr.fetchone() != ('installed',):
            raise ValueError(f'Install {name} on {database} before running its suite')


def verify(args, manifest, registry, changes, report, build):
    module = manifest.name
    addon = Path(manifest.path)
    checkout = Path(tools.config.root_path).parent
    if not db.exist(args.database):
        raise ValueError(f'Create and populate {args.database} with -i {module} --without-demo first')
    installed(args.database, module)
    args.logs.mkdir(parents=True, exist_ok=True)
    browser = '/snap/chromium/current/usr/lib/chromium-browser/chrome'
    env = {
        **os.environ, 'PYTHONPATH': os.pathsep.join(map(str, [checkout, build / 'python'])),
        'PYTHONDONTWRITEBYTECODE': '1',
    }
    if Path(browser).is_file():
        env.setdefault('ODOO_BROWSER_BIN', browser)

    def run(stage, database, *options, tags=None, command=(), script=None):
        log = args.logs / f'{module}_{stage}_{uuid.uuid4().hex}.log'
        entry = [str(checkout / 'odoo-bin')]
        if stage == 'install_lint':
            entry = [str(Path(__file__).with_name('scoped_lint.py')), module]
        argv = [sys.executable, '-B', *entry, *command, '-c', str(args.config), '-d', database, *options]
        if not command or command == ('shell',):
            argv += ['--log-handler=:INFO', f'--logfile={log}']
            if args.port:
                argv += [f'--http-port={args.port}']
            if not command:
                argv += ['--stop-after-init']
        if tags:
            argv += ['--test-enable', '--test-tags', tags]
        with log.open('x') as output:
            result = subprocess.run(
                argv, input=script, text=True, env=env, check=False,
                stdout=subprocess.PIPE if not command or script else output, stderr=subprocess.STDOUT,
            )
        text = log.read_text(errors='replace')
        if result.returncode and not text:
            raise ValueError(f'{stage} exit {result.returncode} ({log}): {(result.stdout or "")[-1200:]}')
        try:
            summary = check_log(text, database, module, tests=bool(tags))
        except ValueError as exc:
            raise ValueError(f'{stage} failed ({log})\n{exc}') from exc
        if result.returncode:
            raise ValueError(f'{stage} exit {result.returncode} ({log}): {(result.stdout or text)[-1200:]}')
        report['checks'].append(summary or f'{stage} passed ({log})')
        report.setdefault('commands', []).append(shlex.join(argv))
        return text

    # The install process scopes native checks to declarations from this addon.
    # Test the real task database separately, so lint counts can never satisfy the suite.
    scratch = 'test_pi_' + uuid.uuid4().hex
    db._create_empty_database(scratch)
    try:
        tags = [f'/test_lint:{cls}.{method}' for cls, method in registry]
        required = {f'{cls}.{method}' for cls, method in registry}
        if any(p.suffix == '.xml' and 'static' not in p.relative_to(addon).parts for p in changes):
            tags.append('migration/base:TestAllViews.test_views')
            required.add('TestAllViews.test_views')
        hoot = any((addon / 'static/tests').rglob('*.test.js'))
        if hoot:
            tags.append('/web:HootSuite.test_check_suite')
            required.add('HootSuite.test_check_suite')
        text = run('install_lint', scratch, '-i', f'{module},test_lint', '--without-demo', tags=','.join(tags))
        installed(scratch, module)
        started = set(re.findall(r': Starting (\w+\.\w+) \.\.\.', text))
        skipped = set(re.findall(r': skipped (\w+\.\w+) :', text))
        if missing := required - (started - skipped):
            raise ValueError(f'Native checks did not run: {sorted(missing)}')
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

    visuals = sorted({
        node.name for source in (addon / 'tests').rglob('test_*.py')
        for node in ast.parse(source.read_bytes(), str(source)).body
        if isinstance(node, ast.ClassDef) and re.fullmatch(r'Test\w*Visual', node.name)
    })
    if args.visual and not visuals:
        raise ValueError(f'{module} needs a Test...Visual class for the UI requirement')
    tags = [f'/{module}', *(f'-:{cls}' for cls in visuals)]
    suite = run('suite', args.database, '-u', module, tags=','.join(tags))
    # Cross-module Hoot wrappers can return early and inflate the Python result count.
    starts = re.findall(rf' odoo\.addons\.{module}\.tests\.\S+: Starting (\w+\.\w+) \.\.\.', suite)
    skipped = re.findall(r': skipped (\w+\.\w+) :', suite)
    if skipped:
        report['checks'].append(f'Skipped: {skipped[:10]}')
    if not set(starts).difference(skipped) and not hoot:
        raise ValueError(f'No executed test from {module} in the module suite. {report["commands"][-1]}')
    if hoot:
        web = run('hoot', args.database, tags=f'hoot/{module}')
        if not re.search(r'\[HOOT\] Passed [1-9]\d* tests? \([1-9]\d* assertions?', web):
            raise ValueError(f'No passing Hoot assertions for {module}. {report["commands"][-1]}')
        report['checks'].extend(re.findall(r'\[HOOT\] Passed .+', web))
    for cls in visuals:
        visual = run('visual', args.database, '-u', module, tags=f'/{module}:{cls}')
        images = re.findall(r'Screenshot in: (.+\.png)$', visual, re.M)
        if not images or ': skipped ' in visual or not all(Path(p).is_file() and Path(p).stat().st_size for p in images):
            raise ValueError(f'{cls}: skipped or missing PNG. {report["commands"][-1]}')
        report['screenshots'].extend(images)
