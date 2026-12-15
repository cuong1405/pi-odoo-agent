"""Scope Community's test_module_operations script to a single disposable install."""
import logging
import sys
from types import SimpleNamespace

from odoo import tools
from odoo.modules.registry import Registry
from odoo.tests import loader, standalone_tests, test_module_operations


def main(config, database, module, action):
    tools.config.parse_config(['-c', config, '-d', database, '--no-http'], setup_logging=True)
    if action == 'standalone':
        Registry(database)
        loader.get_test_modules(module)
        # A dependency can register the same tag. Keep only functions defined in the target.
        functions = [f for f in standalone_tests[module] if f.__module__.startswith(f'odoo.addons.{module}.')]
        if not functions:
            raise ValueError(f'No imported @standalone functions in {module}')
        # The runner imports all dependencies before looking up the tag. Isolate
        # the selected functions so later imports cannot extend the selection.
        tag = f'pi:{module}'
        standalone_tests[tag] = functions
        # The upstream runner catches script exceptions. Always emit those errors
        # so the parent can reject the run even with a quiet workspace config.
        logging.getLogger(test_module_operations.__name__).setLevel(logging.INFO)
        test_module_operations.test_standalone(SimpleNamespace(database=database, standalone=tag))
        return

    if action not in ('cycle', 'uninstall'):
        msg = 'Unknown lifecycle action'
        raise ValueError(msg)
    test_module_operations.test_uninstall(SimpleNamespace(
        database=database, uninstall=module, reinstall=action == 'cycle',
    ))
    with Registry(database).cursor() as cr:
        cr.execute('SELECT state FROM ir_module_module WHERE name=%s', (module,))
        expected = 'installed' if action == 'cycle' else 'uninstalled'
        if cr.fetchone() != (expected,):
            raise ValueError(f'Expected {module} to be {expected}')


if __name__ == '__main__':
    main(*sys.argv[1:])
