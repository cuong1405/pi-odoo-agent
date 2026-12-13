"""Load the target's demo data in the disposable Odoo shell transaction."""

from odoo.modules.loading import load_demo
from odoo.modules.module_graph import ModuleGraph


def check_demo(env, module):
    graph = ModuleGraph(env.cr)
    graph.extend(env.registry._init_modules)
    if not load_demo(env, graph[module], {}, 'init'):
        raise ValueError(f'Demo data failed to load for {module}')
    env.flush_all()


if __name__ == '__main__':
    check_demo(globals()['env'], globals()['module'])
