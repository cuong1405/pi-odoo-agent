---
name: odoo-guideline-examples
description: >-
  Real Odoo 20.0 code, good and bad, mapped to each section of odoo-guidelines and
  odoo-web-guidelines. Use alongside those skills when writing or reviewing an Odoo
  addon. Open the examples for the applicable guideline sections.
---

# Odoo guideline examples

Each example file follows a base guideline file section by section. The snippets quote
Odoo's `crm` addon and use other addons where they illustrate a rule more clearly. Each
snippet has its source path and line range at the pinned revision.

- **Good** illustrates the rule in context.
- **Violation** shows a deviation and describes a correction.
- **Observed** explains a partial match or a case that depends on context.

Read the base guideline for its scope and exceptions. Follow the base guideline when it
differs from an example. Apply the stable policy when reviewing changes to released Odoo
versions, where existing API, XML IDs and translations can constrain the fix.

## Which file to open

Open the example file of every file type you are about to analyse, write or edit, before you
write it, and again when a check or a review reports a finding about that area.

| File you touch | Example file |
| --- | --- |
| New module, bridge, or deciding where a feature goes | [architecture](examples/examples_architecture.md) |
| Adding or moving files, naming a file or directory | [module structure](examples/examples_module_structure.md) |
| `__manifest__.py` | [manifest](examples/examples_manifest.md) |
| Any Python in an addon: imports, model layout, method names, translated strings | [python](examples/examples_python.md) |
| Domains, computes, constraints, `_order`, state methods, transactions, `create` | [orm](examples/examples_orm.md) |
| Field definitions | [fields](examples/examples_fields.md) |
| `controllers/` | [controllers](examples/examples_controllers.md) |
| `views/`, `data/`, any XML record, view inheritance | [xml](examples/examples_xml.md) |
| Report templates, `_get_report_values` | [reports](examples/examples_reports.md) |
| `security/ir.access.csv`, groups | [security](examples/examples_security.md) |
| ORM calls in loops, `search_fetch`, x2many reads | [performance](examples/examples_performance.md) |
| `tests/` | [tests](examples/examples_tests.md) |
| Comments, docstrings, user-facing strings, commit messages | [comments](examples/examples_comments.md) |
| JavaScript under `static/` | [web javascript](examples/examples_web_javascript.md) |
| Owl templates and icons under `static/` or in views | [web templates](examples/examples_web_templates.md) |
| `*.scss` | [web scss](examples/examples_web_scss.md) |
| Hoot tests and tours under `static/tests/` | [web tests](examples/examples_web_tests.md) |
| Images, fonts and libraries shipped under `static/` | [web assets](examples/examples_web_assets.md) |

Use `odoo-security` for security audits and `odoo-stable-policy` for release constraints.

## Provenance

`tools/build_guideline_examples.py` in `pi-odoo-agent` reads the snippets and guideline
headings from Odoo commit `530bc2789e2f5df794cc30f6daa50624db65e5c0`. To regenerate the
examples, run `python3 tools/build_guideline_examples.py --odoo /path/to/odoo` from the
`pi-odoo-agent` checkout. Recheck the line ranges when changing the pin.
