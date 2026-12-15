"""Run the addon's registered standalone tests in a disposable Odoo shell."""
import sys

from odoo import SUPERUSER_ID, api
from odoo.modules.registry import Registry
from odoo.tests import loader, standalone_tests


def run_tests(database, module, tag):
    loader.get_test_modules(module)
    # Match native standalone execution with a fresh cursor per function.
    # Only addon tests may select and invoke module-operation helpers.
    functions = dict.fromkeys(
        func for func in standalone_tests[tag or module]
        if func.__module__.startswith(f'odoo.addons.{module}.tests.')
    )
    if not functions:
        raise ValueError(f'No matching @standalone tests imported by {module}/tests')
    for func in functions:
        with Registry(database).cursor() as cr:
            func(api.Environment(cr, SUPERUSER_ID, {}))
    sys.stdout.write(f'Standalone tests passed: {len(functions)}\n')


if __name__ == '__main__':
    run_tests(globals()['env'].cr.dbname, globals()['module'], globals()['tag'])
