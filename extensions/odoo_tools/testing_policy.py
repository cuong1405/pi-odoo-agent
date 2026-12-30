"""Serialize managed QA operations and reuse completed full verification reports."""

import ast
import fcntl
import hashlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile


def _inputs(task):
    """Hash the working tree, including new files. Commits and Python formatting are immaterial."""
    digest = hashlib.sha256(task['base'].encode())
    config = os.environ.get('ODOO_RC')
    if config:
        digest.update(Path(config).read_bytes())
    for addon in map(Path, task['addons']):
        for file in sorted(addon.rglob('*')):
            relative = file.relative_to(addon)
            if any(p.startswith('.') or p == '__pycache__' for p in relative.parts) or not file.is_file():
                continue
            if file.suffix in {'.pyc', '.pyo'} or (file.suffix in {'.md', '.rst', '.txt'} and 'static' not in relative.parts):
                continue
            content = file.read_bytes()
            if file.suffix == '.py':
                try:
                    tree = ast.parse(content, str(file))
                except SyntaxError:
                    pass  # Leave syntax diagnostics to the runner.
                else:
                    content = ast.dump(tree).encode()
            digest.update(json.dumps([str(file), hashlib.sha256(content).hexdigest()]).encode())
    return digest.hexdigest()


def _save(path, state):
    with NamedTemporaryFile('w', dir=path.parent, delete=False) as tmp:
        json.dump(state, tmp, sort_keys=True)
    os.replace(tmp.name, path)


def _changes_database(tool, params):
    if params.get('dry_run') or params.get('stdout'):
        return False
    action = params.get('action')
    if tool == 'odoo_module':
        if action in ('uninstall', 'force-demo') and params.get('disposable', True):
            return False
        return action not in ('list', 'status')
    return (tool == 'odoo_db' and action != 'dump' or tool == 'odoo_populate'
            or tool == 'odoo_i18n' and action != 'export'
            or tool == 'odoo_shell' and '.commit(' in params['code'])


@contextmanager
def testing_policy(scope, tool, params, report, logs):
    task = scope.get('testing')
    if not task or (tool not in ('odoo_test', 'odoo_verify') and not _changes_database(tool, params)):
        yield
        return
    file = Path(task['directory']) / 'verification.json'
    # Pi serializes tool calls within one session. Protect the shared QA database
    # across processes as well. A cancelled process releases the lock on exit.
    with (logs / (scope['database'] + '.verification.lock')).open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError('QA database busy. Wait for the active operation.') from exc
        if tool != 'odoo_verify':
            yield
            if _changes_database(tool, params) or (tool == 'odoo_test' and params['mode'] != 'run'):
                file.unlink(missing_ok=True)
            return

        digest = _inputs(task)
        state = json.loads(file.read_text()) if file.exists() else {}
        full = state.get('full')
        if state.get('inputs') == digest and full and all(Path(f).is_file() for f in full['files']):
            if full['skipped']:
                raise ValueError('Full verification completed with skips. Target missing methods. Read ' + full['files'][0])
            raise ValueError('Full verification already passed. Reuse ' + full['files'][0])

        yield
        if digest != _inputs(task):
            raise ValueError('Test inputs changed during execution. Evidence discarded.')
        _save(file, {'inputs': digest, 'full': {
            'files': [report['log'], *report['logs'], *report['screenshots']],
            'skipped': any(' skipped:' in check for check in report['checks']),
        }})
