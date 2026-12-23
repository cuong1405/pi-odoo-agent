"""Run Odoo's install checks with the target addon's declarations as inputs."""

import ast
import inspect
import sys
from collections import defaultdict
from functools import partial, update_wrapper
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import odoo.cli
from odoo import models
from odoo.http import Controller
from odoo.modules import Manifest
from odoo.tests import loader


class MethodInput:
    """Expose one declaration and its original contract to Odoo's method linters."""

    def __init__(self, model, definition, name):
        self._original_module = model._original_module
        self.definition = definition
        self.name = name
        self.original = next(
            cls for cls in reversed(model.mro()[1:-1]) if callable(getattr(cls, name, None))
        )

    def __dir__(self):
        return [self.name]

    def __getattr__(self, name):
        return getattr(self.definition, name)

    def mro(self):
        chain = [self, self.definition]
        if self.definition is not self.original:
            chain.append(self.original)
        return [*chain, object]


class AddonRegistry:
    """Scope iteration only. Relations and ORM dependency paths use the real registry."""

    def __init__(self, registry, module, case):
        self.registry = registry
        self.module = module
        self.case = case
        self._init_modules = {module}
        self.definitions = defaultdict(list)
        for cls in models.MetaModel._module_to_models__.get(module, ()):
            self.definitions[cls._name].append(cls)

    def __getattr__(self, name):
        return getattr(self.registry, name)

    def __getitem__(self, name):
        return self.registry[name]

    def __contains__(self, name):
        return name in self.definitions and self.registry[name]._original_module == self.module

    def items(self):
        for name, definitions in self.definitions.items():
            model = self.registry[name]
            if self.case in ('TestDocstring', 'TestLintOverrideSignatures'):
                for cls in definitions:
                    for attr in vars(cls):
                        if attr.startswith('__') or not inspect.isroutine(getattr(cls, attr)):
                            continue
                        method = MethodInput(model, cls, attr)
                        if self.case != 'TestDocstring' or method.original is cls:
                            yield name, method
            elif self.case == 'TestModelDeprecations':
                for cls in definitions:
                    yield name, SimpleNamespace(**{
                        key: getattr(cls, key) for key in vars(cls) if not key.startswith('__')
                    })
            elif self.case == 'TestMethodsOverrideTranslatedFields':
                yield name, SimpleNamespace(
                    _name=name, _fields=model._fields, __mro__=definitions,
                    write=model.write, copy_data=model.copy_data,
                )
            elif self.case == 'TestTableObjects':
                yield name, SimpleNamespace(
                    _abstract=model._abstract, _auto=model._auto,
                    _table_objects={k: obj for k, obj in model._table_objects.items() if obj._module == self.module},
                )
            elif self.case == 'TestIndex':
                yield name, SimpleNamespace(
                    _fields={k: field for k, field in model._fields.items() if self.module in field._modules},
                )
            else:
                raise ValueError(f'No addon scope defined for {self.case}')

    def values(self):
        return (model for _, model in self.items())


def scoped_method(case, module, method):
    name = type(case).__name__
    if name == 'TestAllViews':
        data = case.env['ir.model.data'].search([('module', '=', module), ('model', '=', 'ir.ui.view')])
        views = case.env['ir.ui.view'].with_context(lang=None).browse(data.mapped('res_id')).exists()
        for view in views:
            with case.subTest(name=view.name):
                view._check_xml()
    elif name == 'HootSuite':
        assets = case._get_bundle_assets

        def addon_assets(bundle):
            selected = [asset for asset in assets(bundle) if asset['url'].lstrip('/').startswith(module + '/')]
            if not any(asset['filename'].endswith('.test.js') for asset in selected):
                case.fail(f'No test assets for {module} in {bundle}')
            return selected

        with patch.object(case, '_get_bundle_assets', addon_assets):
            method()
    elif name == 'RoutesLinter':
        # Include the root of an inherited controller so Odoo can merge its routes.
        def belongs(cls):
            return cls.__module__.startswith(f'odoo.addons.{module}.') or any(map(belongs, cls.__subclasses__()))

        roots = {key: list(filter(belongs, classes)) for key, classes in Controller.children_classes.items()}
        with patch.object(Controller, 'children_classes', roots):
            method()
    elif name == 'TestDocstring':
        test_docstring = sys.modules[case.__module__]
        registry = test_docstring.Registry(test_docstring.get_db_name())
        with patch.object(test_docstring, 'Registry', return_value=AddonRegistry(registry, module, name)):
            method()
    else:
        with patch.object(case, 'registry', AddonRegistry(case.registry, module, name)):
            method()


def scoped_modules(case, modules, method):
    for module in modules:
        if type(case).__name__ == 'HootSuite':
            tests = Path(Manifest.for_addon(module).path) / 'static/tests'
            if not any(tests.rglob('*.test.js')):
                continue
        with case.subTest(module=module):
            scoped_method(case, module, method)


def check_test_imports(addon, sources):
    """Check discovery before Odoo filters cases by tags and install phase."""
    loaded = {Path(source.__file__).resolve() for source in sources if getattr(source, '__file__', None)}
    for path in sorted((addon / 'tests').glob('test_*.py')):
        if path.resolve() in loaded:
            continue
        tree = ast.parse(path.read_bytes(), str(path))
        if any(isinstance(method, ast.FunctionDef) and method.name.startswith('test')
               for cls in tree.body if isinstance(cls, ast.ClassDef) and cls.bases
               for method in cls.body):
            raise ValueError(f'Odoo did not discover {path}. Check {addon}/tests/__init__.py for its import.')


def main(modules):
    discover = loader.get_module_test_cases
    get_modules = loader.get_test_modules

    def checked_modules(module):
        sources = get_modules(module)
        if module in modules:
            check_test_imports(Path(Manifest.for_addon(module).path), sources)
        return sources

    def scoped_cases(source):
        for case in discover(source):
            if source.__name__.startswith('odoo.addons.test_lint.tests.') or (
                type(case).__name__, case._testMethodName,
            ) in {('TestAllViews', 'test_views'), ('HootSuite', 'test_check_suite')}:
                method = getattr(case, case._testMethodName)
                scoped = update_wrapper(partial(scoped_modules, case, modules, method), method)
                setattr(case, case._testMethodName, scoped)
            yield case

    # This process only runs the install checks. Odoo owns the test lifecycle,
    # assertion results, logs and exit status. The addon suite uses odoo-bin.
    with patch.object(loader, 'get_test_modules', checked_modules), \
            patch.object(loader, 'get_module_test_cases', scoped_cases):
        odoo.cli.main()


if __name__ == '__main__':
    main(sys.argv.pop(1).split(','))
