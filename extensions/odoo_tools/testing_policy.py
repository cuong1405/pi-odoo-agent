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
    assigned = set()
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
                                    if task['reviewing'] or str(file) in task['files']:
                                        assigned.add((addon.name, key))
                                    methods.setdefault(addon.name, {})[key] = hashlib.sha256(ast.dump(method).encode()).hexdigest()
                                    # Keep decorators, names and signatures in the shared fingerprint.
                                    method.body = []
                    content = ast.dump(tree).encode()
            digest.update(json.dumps([str(file), hashlib.sha256(content).hexdigest()]).encode())
    return digest.hexdigest(), methods, assigned


def _refresh(state, digest, methods):
    if state.get('inputs') != digest:
        state.update(inputs=digest, methods=methods, passes={}, hoot={}, full=None)
    if state['methods'] != methods:
        for module, passed in state['passes'].items():
            for name in list(passed):
                if state['methods'].get(module, {}).get(name) != methods.get(module, {}).get(name):
                    del passed[name]
        state.update(methods=methods, full=None)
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


def _admit(state, task, assigned, modules, params):
    selector = params.get('selector')
    if not selector:
        full = state.get('full')
        if full and all(map(_valid, full['files'])):
            if full['skipped']:
                return 'Full verification completed with skips. Target only missing methods. Read ' + full['files'][0]
            return 'Full verification already passed. Reuse ' + full['files'][0]
        return None

    # Charge the union of requested checks, before execution. Splitting a suite,
    # changing mode, failed launches and editing files cannot refill this budget.
    attempts = state.setdefault('attempts', {})
    if selector.startswith('hoot/'):
        requested = set(_hoot_paths(selector))
        for path in requested:
            suite = path.split('/')[0]
            if not task['reviewing'] and not any(
                Path(file).is_relative_to(Path(addon) / 'static')
                for addon in task['addons'] if Path(addon).name == suite[1:] for file in task['files']
            ):
                return 'No assigned static files for ' + suite
            log = state['hoot'].get(path) or state['hoot'].get(suite)
            if _valid(log):
                return f'{path} already passed. Reuse {log}'
    else:
        if '.' not in selector:
            return 'Managed tests require exact methods. Whole classes disabled.'
        if len(modules) != 1:
            return 'Select one addon for an exact method.'
        module = modules[0]
        names = set(selector.split(','))
        requested = {f'{module}:{name}' for name in names}
        prefix = selector.partition('.')[0] + '.'
        declared = {name for name in state['methods'].get(module, {}) if name.startswith(prefix)}
        covered = {name for name in declared if f'{module}:{name}' in attempts}
        if len(declared) > 1 and (names >= declared or (len(declared) > 3 and names | covered >= declared)):
            return 'Cannot enumerate a whole class across batches.'
        for name in sorted(names):
            log = state['passes'].get(module, {}).get(name)
            if _valid(log):
                return f'{module}:{name} already passed. Reuse {log}.'
            if (module, name) not in assigned:
                return f'{module}:{name} is not declared in an assigned test file.'

    batch = 1 if state['strikes'] >= 2 else 3
    if len(requested) > batch:
        return f'Maximum {batch} exact selections per call.'
    limit = 10 if task['reviewing'] else min(10, task['checks'])
    if len(requested.union(attempts)) > limit:
        return f'Assignment limit of {limit} distinct selections. Report missing evidence.'
    if any(attempts.get(key, 0) >= 3 for key in requested):
        return 'Three attempts exhausted for this selection. Report the blocker.'
    for key in requested:
        attempts[key] = attempts.get(key, 0) + 1
    return None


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

        digest, methods, assigned = _inputs(task)
        state = json.loads(file.read_text()) if file.exists() else {}
        state = _refresh(state, digest, methods)
        if state.get('assignment') != task['assignment']:
            state.update(assignment=task['assignment'], strikes=0, attempts={})
        stop = 'Testing disabled for this assignment. Reuse evidence, hand off or report the missing check.'
        if state['strikes'] >= 3:
            raise ValueError(stop)
        modules = [Path(directory).name for directory in scope['addons']]
        reason = _admit(state, task, assigned, modules, params)
        if reason:
            state['strikes'] += 1
            _save(file, state)
            penalty = ('Request rejected.', 'Single selections only.', stop)[state['strikes'] - 1]
            raise ValueError(f"Testing violation {state['strikes']}/3. {reason} {penalty}")

        _save(file, state)
        receipts = report['_testing'] = {'passes': {}, 'hoot': {}}
        yield  # Failed or interrupted operations never become passing evidence.
        if (digest, methods, assigned) != _inputs(task):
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
