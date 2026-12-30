"""Persistent test admission for managed Pi assignments. No Odoo imports."""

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
    methods = {}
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
                    if relative.parts[0] == 'tests':
                        for cls in tree.body:
                            if not isinstance(cls, ast.ClassDef):
                                continue
                            for method in cls.body:
                                if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)) and method.name.startswith('test'):
                                    key = f'{cls.name}.{method.name}'
                                    methods.setdefault(addon.name, {})[key] = hashlib.sha256(ast.dump(method).encode()).hexdigest()
                                    # Keep decorators, names and signatures in the shared fingerprint.
                                    method.body = []
                    content = ast.dump(tree).encode()
            digest.update(json.dumps([str(file), hashlib.sha256(content).hexdigest()]).encode())
    return digest.hexdigest(), methods


def _refresh(state, digest, methods):
    if state.get('inputs') != digest:
        return {'inputs': digest, 'methods': methods, 'passes': {}, 'hoot': {}}
    if state['methods'] != methods:
        for module, passed in state['passes'].items():
            for name in list(passed):
                if state['methods'].get(module, {}).get(name) != methods.get(module, {}).get(name):
                    del passed[name]
        state.update(methods=methods, full=None, strikes=0)
    return state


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


def record_tests(receipts, module, tags, ran, skipped, log):
    """Only publish these receipts after every native check succeeds."""
    if skipped:
        receipts['skipped'] = True
    if tags.startswith('hoot/'):
        receipts['hoot'].update(dict.fromkeys(_hoot_paths(tags), log))
        return
    passed = receipts['passes'].setdefault(module, {})
    passed.update(dict.fromkeys(ran, log))


def _hoot_paths(selector):
    suite, _, paths = selector.partition('[')
    return paths.rstrip(']').split(',') if paths else ['@' + suite.removeprefix('hoot/')]


def _valid(log):
    return log and Path(log).is_file()


def _admit(state, classes, modules, params):
    selector = params.get('selector')
    if not selector:
        full = state.get('full')
        if full and all(map(_valid, full['files'])):
            if full['skipped']:
                return 'Full verification completed with skips. Target only missing methods. Read ' + full['files'][0]
            return 'Full verification already passed. Reuse ' + full['files'][0]
        return
    if selector.startswith('hoot/'):
        for path in _hoot_paths(selector):
            log = state['hoot'].get(path) or state['hoot'].get(path.split('/')[0])
            if _valid(log):
                return f'{path} already passed. Reuse {log}'
        return

    methods = set(selector.split(','))
    cls = selector.partition('.')[0]
    declared = {name for module in modules for name in classes.get(module, {}) if name.startswith(cls + '.')}
    whole = '.' not in selector
    if whole and state['strikes'] >= 2:
        return 'Whole classes disabled. Select a missing method.'
    for module in modules:
        passed = state['passes'].get(module, {})
        for name, log in passed.items():
            if (name.startswith(cls + '.') if whole else name in methods) and _valid(log):
                return f'{module}:{name} already passed. Reuse {log}. Select only missing methods.'
    if not whole and len(declared) > 1 and methods >= declared:
        return 'Do not enumerate an entire class. Select only required methods.'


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
        if tool not in ('odoo_test', 'odoo_verify'):
            yield
            if file.exists():
                state = json.loads(file.read_text())
                state.update(passes={}, hoot={}, full=None)
                _save(file, state)
            return

        digest, methods = _inputs(task)
        state = json.loads(file.read_text()) if file.exists() else {}
        state = _refresh(state, digest, methods)
        if state.get('assignment') != task['assignment']:
            state.update(assignment=task['assignment'], strikes=0)
        stop = 'Testing disabled for this assignment. Reuse evidence, hand off or report the missing check.'
        if state['strikes'] >= 3:
            raise ValueError(stop)
        modules = [Path(directory).name for directory in scope['addons']]
        reason = _admit(state, methods, modules, params)
        if reason:
            state['strikes'] += 1
            _save(file, state)
            penalty = ('Request rejected.', 'Whole classes disabled.', stop)[state['strikes'] - 1]
            raise ValueError(f"Testing violation {state['strikes']}/3. {reason} {penalty}")

        receipts = report['_testing'] = {'passes': {}, 'hoot': {}}
        yield  # Failed or interrupted operations never become passing evidence.
        if (digest, methods) != _inputs(task):
            raise ValueError('Test inputs changed during execution. Evidence discarded.')
        for module, passed in receipts['passes'].items():
            state['passes'].setdefault(module, {}).update(passed)
        state['hoot'].update(receipts['hoot'])
        if tool == 'odoo_verify':
            state['full'] = {
                'files': [report['log'], *report['logs'], *report['screenshots']],
                'skipped': receipts.get('skipped', False),
            }
        _save(file, state)
