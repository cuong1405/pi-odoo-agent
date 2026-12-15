"""Run Community generators and formatters in private copies only."""
import ast
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path

from odoo import release, tools
from odoo.cli.upgrade_code import FileManager, migrate
from odoo.modules import Manifest

CHECKOUT = Path(tools.config.root_path).parent
SCRIPTS = CHECKOUT / 'odoo/upgrade_code'


def upgrade_scripts():
    for path in sorted(SCRIPTS.glob('*.py')):
        if path.is_symlink() or not re.fullmatch(r'[\w.-]+\.py', path.name):
            continue
        tree = ast.parse(path.read_bytes())
        if any(isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name == 'upgrade' for node in tree.body):
            yield path.name


def source(addon, action, params, logs):
    """Never write to the checkout. Isolate even scripts that use FileManager.get_file."""
    if action == 'cloc':
        command = [sys.executable, '-B', CHECKOUT / 'odoo-bin', 'cloc']
        paths = params.get('paths', ['.'])
        if not paths:
            msg = 'Expected at least one directory'
            raise ValueError(msg)
        for name in paths:
            path = addon / name
            if Path(name).is_absolute() or path.resolve() != path or not path.is_dir():
                msg = 'Use addon-relative directories for cloc'
                raise ValueError(msg)
            command.extend(['-p', path])
        if params.get('verbose'):
            log = logs / f'{addon.name}_cloc_{os.urandom(8).hex()}.log'
            with log.open('w') as output:
                subprocess.run([*command, '-v'], stdout=output, check=True)
            return f'Per-file line counts and exclusions: {log}'
        output = subprocess.check_output(command, text=True)
        lines, other, code = output.rstrip().splitlines()[-1].split()
        return f'{addon.name} {lines} lines, {code} code, {other} other'
    if action == 'scaffold' and addon.exists():
        message = 'Scaffold needs an unused addon path'
        raise ValueError(message)
    preview = Path(tempfile.mkdtemp(dir=logs, prefix=f'{addon.name}_{action}_'))
    if action == 'scaffold':
        options = ['--template', params['template']] if 'template' in params else []
        subprocess.run([sys.executable, '-B', CHECKOUT / 'odoo-bin', 'scaffold', *options, addon.name, preview],
                       check=True, stdout=subprocess.DEVNULL)
        return f'Scaffold preview {preview / addon.name}'
    script = params.get('script')
    if script:
        if script not in upgrade_scripts():
            msg = 'Expected a migration filename from Community odoo/upgrade_code/'
            raise ValueError(msg)
        options = ['--script', SCRIPTS / script]
        selection = {'script': str(SCRIPTS / script)}
        needs_access = script == '19.4-00-ir-access.py'
    else:
        start, end = params['from'], params.get('to', release.version)
        low, high = tools.parse_version(start), tools.parse_version(end)
        if low > high:
            msg = 'Expected from <= to'
            raise ValueError(msg)
        options = ['--from', start]
        if 'to' in params:
            options.extend(['--to', end])
        selection = {'from_version': low, 'to_version': high}
        needs_access = low <= tools.parse_version('19.4') <= high
    # Standalone upgrade_code honors only --addons-path. odoo-bin adds Community too.
    shutil.copytree(addon, preview / addon.name, ignore=shutil.ignore_patterns('.git', '__pycache__'), symlinks=True)
    if any(path.is_symlink() for path in preview.rglob('*')):
        message = 'Cannot migrate a symlinked addon'
        raise ValueError(message)
    glob = params.get('glob', '**/*')
    dry_run = params.get('dry_run', False)
    if needs_access:
        tools.config.parse_config([], setup_logging=False)
        return access_preview(addon, preview, selection, glob, dry_run)
    if dry_run:
        options.append('--dry-run')
    if 'glob' in params:
        options.extend(['--glob', glob])
    result = subprocess.run([
        sys.executable, '-B', CHECKOUT / 'odoo/cli/upgrade_code.py',
        '--addons-path', preview, *options,
    ], cwd=preview, capture_output=True, text=True, check=False)
    # Native exit 1 also means a successful rewrite. A traceback is never success.
    changed = re.findall(r'^(?:updated|deleted): .+', result.stdout, re.MULTILINE)
    if result.returncode != int(bool(changed)) or 'Traceback' in result.stderr:
        raise ValueError(result.stderr[-900:] or 'Migration failed')
    (preview / 'changes.log').write_text(result.stdout + result.stderr)
    status = 'would change' if dry_run else 'changed'
    return f'{len(changed)} files {status} in preview {preview}. See changes.log.'


def access_preview(addon, preview, selection, glob, dry_run):
    """The access converter needs base groups and transitive dependency declarations."""
    with tempfile.TemporaryDirectory(dir=preview.parent) as temporary:
        # Materialize only the sources read by this script. Never give FileManager
        # the original paths, even in dry-run mode.
        pending = ['base', *ast.literal_eval((addon / '__manifest__.py').read_text()).get('depends', [])]
        seen = {addon.name}
        while pending:
            name = pending.pop()
            if name in seen:
                continue
            manifest = Manifest.for_addon(name)
            if not manifest:
                raise ValueError(f'Missing dependency {name} for access conversion')
            seen.add(name)
            pending.extend(manifest['depends'])
            src = Path(manifest.path)
            for path in src.rglob('*'):
                if path.suffix in ('.py', '.xml', '.csv') and path.is_file() and not path.is_symlink():
                    dest = Path(temporary) / name / path.relative_to(src)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(path, dest)
        manager = FileManager([str(preview), temporary], glob)
        with (preview / 'changes.log').open('w') as log, redirect_stdout(log):
            handler = logging.StreamHandler(log)
            logger = logging.getLogger()
            logger.addHandler(handler)
            try:
                migrate(manager, '', dry_run=True, **selection)
            finally:
                logger.removeHandler(handler)
        changes = [file for file in manager if file.dirty and file.addon == preview / addon.name]
        for file in changes:
            if not file.path.resolve().is_relative_to(preview / addon.name):
                msg = 'Migration escaped the addon preview'
                raise ValueError(msg)
            if not dry_run:
                file._save()
    status = 'would change' if dry_run else 'changed'
    return f'{len(changes)} target files {status} in {preview}. Review changes.log and access rules manually.'


def javascript(addon, action, base, logs, build):
    """Recreate the relevant Git state without loading addon-provided npm scripts or hooks."""
    if not re.fullmatch(r'[0-9a-f]{7,40}', base):
        msg = 'Expected a Git base'
        raise ValueError(msg)
    package = CHECKOUT / 'addons/web/tooling/_package.json'
    if not (build / 'node_modules/.bin/eslint').is_file() or not (build / 'package.json').is_file() or (
        (build / 'package.json').read_bytes() != package.read_bytes()
    ):
        msg = 'Run bash tools/setup_odoo.sh from pi-setup on the host before JavaScript checks'
        raise ValueError(msg)

    def git(*args, cwd=addon):
        return subprocess.check_output(['git', '-C', cwd, '-c', 'core.hooksPath=/dev/null', *args])

    def names(*args):
        return {Path(os.fsdecode(item)) for item in git(*args, '-z', '--', 'static').split(b'\0') if item}

    staged = action == 'format-staged'
    if staged:
        files = names('diff', '--relative', '--cached', '--name-only', '--diff-filter=ACMR')
    else:
        files = names('ls-files', '--cached', '--others', '--exclude-standard')
    files = sorted(p for p in files if p.suffix == '.js' and p.parts[:2] not in (('static', 'lib'), ('static', 'libs'))
                   and (staged or (addon / p).is_file()))
    if not files:
        msg = 'No eligible JavaScript files in the selected scope'
        raise ValueError(msg)
    preview = Path(tempfile.mkdtemp(dir=logs, prefix=f'{addon.name}_{action}_'))
    target = preview / 'addons' / addon.name
    git('init', '-q', cwd=preview)
    if action.endswith('-diff'):
        tracked = names('ls-tree', '-r', '--name-only', base)
        for path in tracked.intersection(files):
            dest = target / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(git('show', f'{base}:./{path}'))
        git('add', '-f', '.', cwd=preview)
    git('-c', 'user.name=Pi', '-c', 'user.email=pi@example.invalid', '-c', 'commit.gpgsign=false',
        'commit', '--allow-empty', '-qm', 'Preview base', cwd=preview)
    for path in files:
        dest = target / path
        if (addon / path).resolve() != addon / path or not dest.resolve().is_relative_to(target):
            raise ValueError(f'Cannot preview symlink {path}')
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(git('show', f':./{path}') if staged else (addon / path).read_bytes())
    if staged:
        git('add', '-f', 'addons', cwd=preview)
    shutil.copyfile(package, preview / 'package.json')
    shutil.copyfile(CHECKOUT / 'addons/web/tooling/_eslintrc.json', preview / '.eslintrc.json')
    # Community's ignore file excludes custom modules. The private tree contains only selected JS.
    (preview / 'node_modules').symlink_to(build / 'node_modules', target_is_directory=True)
    log = preview / 'checks.log'
    try:
        with log.open('w') as stream:
            result = subprocess.run(['npm', '--ignore-scripts', 'run', action], cwd=preview, stdout=stream,
                                    stderr=subprocess.STDOUT, check=False,
                                    env={**os.environ, 'ESLINT_PLUGIN_DIFF_COMMIT': 'HEAD'})
    finally:
        (preview / 'node_modules').unlink()
    if result.returncode:
        raise ValueError(f'{action} failed ({log})\n{log.read_text(errors="replace")[-1100:]}')
    return f'{action} passed. Inspect {target}\n{log}'
