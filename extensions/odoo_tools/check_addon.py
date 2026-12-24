"""Run repository-local checks using the Odoo 20 checkout on PYTHONPATH."""

import ast
import fnmatch
import inspect
import json
import os
import py_compile
import re
import subprocess
import sys
import tempfile
import unittest
from functools import cache
from pathlib import Path
from unittest.mock import patch

import odoo.addons
from lxml import etree
from odoo import tools
from odoo.addons.test_lint.tests.common import LintCase, RegistryLintCase
from odoo.addons.test_lint.tests.test_manifests import DATA_DIRS, ManifestLinter
from odoo.addons.test_lint.tests.test_markers import EXTENSIONS, TestConflictMarkers
from odoo.addons.test_lint.tests.test_sql_injection import SQLInjectionLinter
from odoo.modules import Manifest
from odoo.tests import loader

CHECKOUT = Path(tools.config.root_path).parent
LINT = CHECKOUT / 'odoo/addons/test_lint/tests'
TOOLING = CHECKOUT / 'addons/web/tooling'
BUILD = Path(os.environ.get('ODOO_CHECK_TOOLS', CHECKOUT.parent / '.pi-odoo-checks')) / 'current'


def lint_cases():
    """Use the same imported tests and discovery order as Odoo's suite."""
    for module in loader.get_test_modules('test_lint'):
        for case in loader.get_module_test_cases(module):
            if 'standard' not in case.test_tags:
                stage = 'nonstandard'
            elif module.__name__.endswith('.test_checkers'):
                stage = 'checker self-tests'
            elif isinstance(case, RegistryLintCase) or not isinstance(case, LintCase):
                stage = 'registry'
            elif module.__name__.split('.')[-1] in {
                'test_sql_injection', 'test_markers', 'test_manifests', 'test_pylint', 'test_eslint',
            }:
                stage = 'scoped adapter'
            else:
                stage = 'static'
            yield stage, case


def git(addon, *args):
    return subprocess.check_output(['git', '-C', addon, *args], text=True)


def changed_files(addon, base):
    tracked = git(addon, 'diff', '--relative', '--no-renames', '--name-only', '-z', base, '--', '.')
    new = git(addon, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.')
    return {addon / name for name in (tracked + new).split('\0') if name}


@cache
def changed_ranges(addon, base, path):
    diff = git(addon, 'diff', '--no-ext-diff', '--no-renames', '-U0', base, '--', str(path))
    return re.findall(r'^@@ .*? \+(\d+)(?:,(\d+))? @@', diff, re.MULTILINE)


def changed_line(addon, base, path, first, last):
    hunks = changed_ranges(addon, base, path)
    return not hunks or any(
        int(start) <= last and first < int(start) + int(count or 1)
        for start, count in hunks if count != '0'
    )


MESSAGE_ASSERTIONS = {
    name for name, method in inspect.getmembers(unittest.TestCase, inspect.isfunction)
    if name.startswith('assert') and 'msg' in inspect.signature(method).parameters
} | {'assertTreesEqual'}
CONTEXT_ASSERTIONS = {'assertRaises', 'assertRaisesRegex', 'assertWarns', 'assertWarnsRegex'}


def check_test_code(addon, base, path):
    """Check changed test calls without passing msg to unsupported helpers or callbacks."""
    tree = ast.parse(path.read_bytes(), str(path))
    contexts = {item.context_expr for stmt in ast.walk(tree) if isinstance(stmt, ast.With) for item in stmt.items}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        method = node.func.attr
        if method == 'commit' and ast.unparse(node.func.value) in {'self.cr', 'cls.cr', 'self.env.cr', 'cls.env.cr'}:
            error = 'Never commit the test transaction. Run hooks directly.'
        elif (isinstance(node.func.value, ast.Name) and node.func.value.id == 'self'
              and (method in MESSAGE_ASSERTIONS or (method in CONTEXT_ASSERTIONS and node in contexts))):
            msg = next((kw.value for kw in node.keywords if kw.arg == 'msg'), None)
            if msg is not None and (not isinstance(msg, ast.Constant)
                                    or (isinstance(msg.value, str) and msg.value.strip())):
                continue
            error = f'{method} requires msg= explaining the scenario, business rule and where to investigate.'
        else:
            continue
        if base is None or changed_line(addon, base, path, node.lineno, node.end_lineno):
            raise ValueError(f'{path}:{node.lineno}: {error}')


def compile_and_lint(addon, base, files):
    python_files = sorted(path for path in files if path.suffix == '.py')
    if not python_files:
        return
    with tempfile.TemporaryDirectory() as directory:
        for index, path in enumerate(python_files):
            py_compile.compile(str(path), cfile=f'{directory}/{index}.pyc', doraise=True)
            if path.relative_to(addon).parts[0] == 'tests':
                check_test_code(addon, base, path)

    ruff = Path(sys.executable).with_name('ruff')
    config = CHECKOUT / 'ruff.toml'
    result = subprocess.run(
        [ruff, 'check', '--no-cache', '--config', config, '--output-format=json', *python_files],
        stdout=subprocess.PIPE, text=True, check=False,
    )
    if result.returncode not in (0, 1):
        result.check_returncode()
    # Preserve the existing rule that lint in untouched lines belongs to the old code.
    errors = []
    for issue in json.loads(result.stdout):
        path = Path(issue['filename'])
        first, last = issue['location']['row'], issue['end_location']['row']
        if base is None or changed_line(addon, base, path, first, last):
            errors.append(f"{path}:{first} {issue['code']} {issue['message']}")
    if errors:
        raise ValueError('\n'.join(errors[:12]))
    # Reuse test_pylint's plugins without linting the entire framework and unrelated addons.
    plugins = sorted(p.stem for p in LINT.glob('_odoo_checker_*.py'))
    if not plugins or not (BUILD / 'python/pylint').is_dir():
        message = 'Missing Odoo Pylint tooling. Run bash tools/setup_odoo.sh from pi-setup on the host.'
        raise ValueError(message)
    result = subprocess.run([
        sys.executable, '-B', '-m', 'pylint', '--rcfile=/dev/null', '--persistent=n', '--reports=n',
        '--score=n', '--disable=all', '--enable=odoo,used-before-assignment,undefined-variable,eval-used,unreachable,function-redefined',
        '--load-plugins=' + ','.join(['_pylint_path_setup', *plugins]),
        *python_files,
    ], capture_output=True, text=True, check=False, env={
        **os.environ, 'PYTHONPATH': os.pathsep.join(map(str, [LINT, BUILD / 'python', CHECKOUT])),
        'ADDONS_PATH': os.pathsep.join(odoo.addons.__path__),
    })
    if result.returncode:
        raise ValueError(f'Odoo Pylint failed\n{result.stdout[:1600]}\n{result.stderr[-1000:]}')


def static_addon_paths():
    """Make dependencies visible to static checks without creating a data directory."""
    for root in (*tools.config['addons_path'], tools.config.addons_community_dir):
        if root not in odoo.addons.__path__:
            odoo.addons.__path__.append(root)


def selected_python_files(addon, base=None):
    if base is None:
        names = git(addon, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.py')
        candidates = {addon / name for name in names.split('\0') if name}
    else:
        if not re.fullmatch(r'[0-9a-f]{7,40}', base):
            message = 'Expected the task base commit hash'
            raise ValueError(message)
        candidates = changed_files(addon, base)
    files = {p for p in candidates if p.suffix == '.py' and p.is_file()}
    for path in files:
        if path.resolve() != path:
            raise ValueError(f'Cannot process symlink {path}')
    return files


def python_format(addons, base=None):
    files = sorted({path for addon in addons for path in selected_python_files(addon, base)})
    if not files:
        return 'No Python files in the selected scope'
    ruff = Path(sys.executable).with_name('ruff')
    for path in files:
        if path.stat().st_nlink > 1:
            raise ValueError(f'Cannot format hard-linked file {path}')
    command = [ruff, 'format', '--no-cache', '--config', CHECKOUT / 'ruff.toml']
    # Check every input before writing. Ruff returns 1 for pending formatting.
    preview = subprocess.run([*command, '--check', *files], capture_output=True, text=True, check=False)
    if preview.returncode == 0:
        return preview.stdout.strip()
    if preview.returncode != 1:
        raise ValueError((preview.stderr + preview.stdout).strip())
    result = subprocess.run([*command, *files], capture_output=True, text=True, check=False)
    if result.returncode:
        raise ValueError((result.stderr + result.stdout).strip())
    return result.stdout.strip()


def python_lint(addon, base=None):
    files = selected_python_files(addon, base)
    if not files:
        return f'{addon.name}: no Python files in the selected scope'
    compile_and_lint(addon, base, files)
    return f'{addon.name}: Python lint passed for {len(files)} file(s)'


def check_assets(addon, base, files, manifest):
    data = set(manifest['data']) | set(manifest['demo'])
    schema = etree.RelaxNG(file=str(CHECKOUT / 'odoo/import_xml.rng'))
    javascript = []
    for path in sorted(files):
        relative = path.relative_to(addon)
        if relative.parts[:2] in (('static', 'lib'), ('static', 'libs')):
            continue
        if path.suffix == '.xml':
            tree = etree.parse(str(path), etree.XMLParser(resolve_entities=False, no_network=True))
            if str(relative) in data:
                schema.assertValid(tree)
        elif path.suffix == '.js' and relative.parts[0] == 'static':
            javascript.append(path)
        elif path.suffix in ('.css', '.scss'):
            for line, content in enumerate(path.read_text().splitlines(), 1):
                if re.match(r' *\t', content) and changed_line(addon, base, path, line, line):
                    raise ValueError(f'{path}:{line} use spaces for indentation')
    if not javascript:
        return
    eslint = BUILD / 'node_modules/.bin/eslint'
    if not eslint.exists() or any(
        not (BUILD / name).is_file() or (BUILD / name).read_bytes() != (TOOLING / f'_{name.lstrip(".")}').read_bytes()
        for name in ('package.json', '.eslintrc.json', '.eslintignore')
    ):
        message = 'Missing or outdated web tooling. Run bash tools/setup_odoo.sh from pi-setup on the host.'
        raise ValueError(message)
    strict = re.fullmatch(r'point_of_sale|(?:pos|iot|obox)(?:_.*)?|.*_pos(?:_.*)?', addon.name)
    errors = []
    # test_lint's basic rules include Owl checks absent from the formatting config.
    for config in (LINT / 'eslintrc', BUILD / '.eslintrc.json'):
        result = subprocess.run([
            eslint, '--no-ignore', '--no-eslintrc', '--resolve-plugins-relative-to', BUILD,
            '--config', config, '--format', 'json', *javascript,
        ], cwd=BUILD, capture_output=True, text=True, check=False)
        if result.returncode not in (0, 1):
            raise ValueError(f'ESLint failed: {result.stderr[-1200:]}')
        for report in json.loads(result.stdout):
            path = Path(report['filePath'])
            for issue in report['messages']:
                line = issue.get('line', 1)
                if strict or issue.get('fatal') or config.parent == LINT or changed_line(
                    addon, base, path, line, issue.get('endLine', line),
                ):
                    errors.append(f"{path}:{line} {issue['ruleId']} {issue['message']}")
    if errors:
        raise ValueError('\n'.join(dict.fromkeys(errors))[:2000])


def check_sql(path):
    # The full SQL test also walks the entire framework. Use its visitor on this file.
    case = LintCase()
    ignored = case.noqa_lines(str(path), noqa='# pylint: disable=sql-injection')

    def report(node):
        if node.lineno not in ignored:
            raise ValueError(f'{path}:{node.lineno} Odoo SQL injection check failed')

    visitor = SQLInjectionLinter()
    visitor.add_error = report
    case.visit_python_file(str(path), visitor)


def native_checks(manifest, changes):
    addon = Path(manifest.path)
    files = {path for path in changes if path.is_file()}
    # Odoo's lint cases normally enumerate every configured addon. Scope their inputs
    # in this short-lived process. Keep package-level checks on the whole package.

    def changed_only(case, *globs):
        names = sorted(map(str, files))
        for pattern in globs:
            names = fnmatch.filter(names, pattern)
        return names

    # With no Odoo test runner, use unittest's standalone subTest (raise on failure).
    with patch.object(Manifest, 'all_addon_manifests', return_value=[manifest]), \
            patch.object(LintCase, 'subTest', unittest.TestCase.subTest), \
            patch.object(LintCase, 'iter_module_files', changed_only):
        for stage, case in lint_cases():
            if stage == 'static':
                getattr(case, case._testMethodName)()
        if any(path.name == '__manifest__.py' or path.relative_to(addon).parts[0] in DATA_DIRS for path in changes):
            # Upstream's full manifest test also imposes Odoo SA licensing on custom addons.
            ManifestLinter()._test_manifest_keys(manifest)
            ManifestLinter()._test_data_files(manifest)
        for path in sorted(files):
            if path.suffix in EXTENSIONS:
                TestConflictMarkers().check_file(str(path))
            if path.suffix == '.py' and '/tests/test_' not in str(path):
                check_sql(path)


def registry_cases():
    cases = [case.id().split('.')[-2:] for stage, case in lint_cases() if stage == 'registry']
    if not cases:
        message = 'No native test_lint registry cases discovered'
        raise ValueError(message)
    return cases


def check_targets(addons, base, *, static):
    if not re.fullmatch(r'[0-9a-f]{7,40}', base):
        message = 'Expected the task base commit hash'
        raise ValueError(message)
    targets = {}
    for addon in addons:
        manifest = Manifest.for_addon(addon.name)
        if not manifest or Path(manifest.path).resolve() != addon:
            raise ValueError(f'Odoo resolved {addon.name} to {manifest and manifest.path}, expected {addon}. '
                             f'Check addons_path in {tools.config["config"]}.')
        changes = changed_files(addon, base)
        targets[addon.name] = (manifest, changes)
        if not static:
            continue
        files = {p for p in changes if p.is_file()}
        compile_and_lint(addon, base, files)
        check_assets(addon, base, files, manifest)
        native_checks(manifest, changes)
    return targets
