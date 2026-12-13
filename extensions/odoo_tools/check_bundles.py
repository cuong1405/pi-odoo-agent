"""Run inside odoo-bin shell on the disposable registry, which rolls back on exit."""

from odoo.modules import Manifest


def check_bundles(env, module):
    # Compile full bundles in their Odoo context. A partial SCSS file can require
    # variables or mixins defined by a dependency earlier in the bundle.
    qweb = env['ir.qweb']
    bundles = set(Manifest.for_addon(module).get('assets', {}))
    installed = env['ir.module.module'].search([('state', '=', 'installed')])
    includes = {
        (name, item[1])
        for mod in installed for name, items in Manifest.for_addon(mod.name).get('assets', {}).items()
        for item in items if isinstance(item, (list, tuple)) and item[0] == 'include'
    }
    while parents := {name for name, child in includes if child in bundles} - bundles:
        bundles.update(parents)
    for name in sorted(bundles):
        if name.rsplit('.', 1)[-1].startswith('_'):
            continue
        bundle = qweb._get_asset_bundle(name)
        if bundle.stylesheets:
            bundle.preprocess_css()
            if bundle.css_errors:
                raise ValueError('\n'.join(bundle.css_errors))
        if bundle.javascripts or bundle.templates:
            bundle.js()


if __name__ == '__main__':
    check_bundles(globals()['env'], globals()['module'])
