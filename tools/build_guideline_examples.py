#!/usr/bin/env python3
"""Build skills/odoo-guideline-examples/ from the Odoo source.

Every code block of the examples is copied verbatim from `git show <COMMIT>:<path>` of an Odoo
checkout, so a snippet cannot drift from the source or be mistyped. What is curated by hand is
the table below: for each guideline section, which file and line range of that commit shows the
rule followed (good) or broken (bad). Line numbers belong to COMMIT; to refresh the examples for a
newer commit, update COMMIT and re-check each range. The script rejects invalid ranges and prints
each snippet's first line so a moved range is easy to spot.

    python3 tools/build_guideline_examples.py [--odoo ~/src/odoo/odoo]

The guideline headings are checked against the `skills/` tree at the same commit.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

COMMIT = "530bc2789e2f5df794cc30f6daa50624db65e5c0"
OUT = Path(__file__).resolve().parent.parent / "skills" / "odoo-guideline-examples"

# kind: good | bad | note (observed, neither clean nor a clear violation) | tree. Paths are relative to the root of the odoo repository.
# (kind, path, first line, last line, note)  -- for "tree": (kind, directory, None, None, note)
G, B, T, N = "good", "bad", "tree", "note"

# file -> (title, guideline domain file, [(section title, guideline anchor, rule in one line, [entries])])
SPEC: dict[str, tuple[str, str, list]] = {
    "examples_architecture.md": ("Architecture", "odoo-guidelines/guidelines/architecture.md", [
        ("Put code in the module that owns its concern", "put-code-in-the-module-that-owns-its-concern",
         "A feature that connects two apps goes in a bridge module that depends on both and is auto_install.",
         [(G, "addons/sale_crm/__manifest__.py", 17, 27,
           "`sale_crm` connects the sale and crm apps: depends on both, `auto_install` so it is installed exactly when both are.")]),
    ]),
    "examples_module_structure.md": ("Module structure", "odoo-guidelines/guidelines/module_structure.md", [
        ("Module structure and file naming", "module-structure-and-file-naming",
         "Standard directories, one model class per file named after the model, suffix conventions.",
         [(T, "addons/crm/wizard", None, None, "Wizard: `<transient>.py` + `<transient>_views.xml`."),
          (T, "addons/crm/report", None, None, "Statistics (SQL view) report: `<model>_report.py` + `<model>_report_views.xml` (here `crm_activity_report`)."),
          (T, "addons/crm/security", None, None, "Access rows in `ir.access.csv`, groups in `<module>_security.xml`."),
          (B, "addons/crm/models/crm_lead_scoring_frequency.py", 7, 20,
           "Two model classes in one file: each model gets its own file named after it."),
          (T, "addons/crm/controllers", None, None, "`main.py` is the legacy controller name; prefer a feature name, or `<inherited_module>.py` when extending.")]),
    ]),
    "examples_manifest.md": ("Manifest", "odoo-guidelines/guidelines/manifest.md", [
        ("Manifest", "manifest",
         "Direct dependencies only (never `base`), correct license, `application` only for full apps, assets declared in the manifest.",
         [(G, "addons/crm/__manifest__.py", 1, 23,
           "`depends` lists direct dependencies and not `base`."),
          (G, "addons/crm/__manifest__.py", 64, 71,
           "`demo` files are separate from `data`; `application` is True because crm is a full app."),
          (G, "addons/crm/__manifest__.py", 97, 108,
           "Test assets declared in the manifest `assets` key, and the license set deliberately.")]),
    ]),
    "examples_python.md": ("Python: imports, naming, translation", "odoo-guidelines/guidelines/python.md", [
        ("Imports", "imports",
         "Four groups, each alphabetically sorted: stdlib, third-party, `odoo`, `odoo.addons.*`.",
         [(G, "addons/crm/models/crm_stage.py", 1, 5, "`odoo` group sorted."),
          (B, "addons/crm/models/crm_lead.py", 3, 21,
           "`odoo.addons.*` imports sit between `odoo` imports, and `odoo.tools.translate` comes before `odoo.tools`. Sort the core imports together and put the addon imports in their own group below."),
          (B, "addons/crm/models/crm_team_member.py", 4, 9,
           "`from ast import literal_eval` is split from the other stdlib imports by a blank line, and `_` comes last in the `odoo` import where the ruff isort order puts it first.")]),
        ("Naming and model layout", "naming-and-model-layout",
         "Dotted singular `_name`; method-name patterns (`_compute_*`, `_default_*`, `action_*`); private attributes first, then fields, then constraints and indexes, then computes, CRUD overrides, actions.",
         [(G, "addons/crm/models/crm_lead.py", 84, 100, "Private attributes (`_name`, `_description`, `_order`, `_inherit`) open the model."),
          (G, "addons/crm/models/crm_lead.py", 249, 255, "`models.Constraint` / `models.Index` attributes follow the fields; the attribute names start with `_`."),
          (G, "addons/crm/models/crm_lead.py", 518, 521, "`_compute_prorated_revenue` follows `_compute_<field>` and names both dependencies it reads.")]),
        ("Translate only static literals", "translate-only-static-literals",
         "Pass values as arguments of the lookup, never format before or after it; use `self.env._` in model code.",
         [(N, "addons/crm/models/crm_lead.py", 934, 935, "The static literal and value argument are correct. New model code uses `self.env._` in place of the legacy `_` helper."),
          (G, "addons/account/models/account_reconcile_model.py", 179, 181, "`self.env._(...)` with a static literal, the current API."),
          (G, "addons/account_edi_ubl_cii/models/account_edi_common.py", 1537, 1537, "`self.env._` with a value argument."),
          (B, "addons/crm/models/crm_lead.py", 392, 392, "Formatting after the lookup bypasses placeholder validation. Pass the value to `self.env._(\"%s's opportunity\", lead.partner_id.name)`.")]),
    ]),
    "examples_orm.md": ("ORM", "odoo-guidelines/guidelines/orm.md", [
        ("Recordsets, domains and context", "recordsets-domains-and-context",
         "Combine domains with `odoo.fields.Domain`; never hand-build `'&'`/`'|'` prefix lists.",
         [(G, "addons/crm/models/crm_team.py", 458, 465, "`Domain.AND([...])` and `&=` with `Domain(...)`."),
          (G, "addons/crm/models/crm_stage.py", 39, 42, "Inline domains combined with the `|` operator."),
          (B, "addons/crm/models/crm_team.py", 205, 208, "Hand-built prefix notation `'&', '|', ...`. Fix: combine `Domain` objects with `&` and `|`."),
          (B, "addons/crm/models/crm_lead.py", 1017, 1020, "Hand-built `['|', ...]` list for a domain that is then extended.")]),
        ("Computes, onchange and constraints", "computes-onchange-and-constraints",
         "`@api.model_create_multi` for `create`; SQL constraints and indexes as model attributes (`models.Constraint`, `models.Index`), never `_sql_constraints`.",
         [(G, "addons/crm/models/crm_lead.py", 728, 733, "`create` takes `vals_list` and is decorated with `@api.model_create_multi`."),
          (G, "addons/crm/models/crm_lead.py", 249, 255, "`models.Constraint` and `models.Index` attributes.")]),
        ("End `_order` on a unique field", "end-_order-on-a-unique-field",
         "A model's `_order` ends with a unique field, usually `id`.",
         [(G, "addons/crm/models/crm_stage.py", 25, 25, "`_order = \"sequence, name, id\"`."),
          (G, "addons/crm/models/crm_lead.py", 88, 88, "`_order = \"priority desc, id desc\"`: `id desc` after a `desc` term."),
          (B, "addons/crm/models/crm_recurring_plan.py", 8, 16, "`_order = \"sequence\"`: two plans with the same sequence come back in any order. Fix: `\"sequence, id\"`.")]),
        ("Set a state, never flip it", "set-a-state-never-flip-it",
         "A method sets a fixed state; a state that goes both ways gets one method per direction.",
         [(G, "addons/crm/models/crm_lead.py", 1051, 1055, "`action_set_lost` always archives the lead and sets its probability to zero."),
          (G, "addons/hr_recruitment/models/hr_applicant.py", 1117, 1123, "`action_archive` / `action_unarchive`: one method per direction."),
          (B, "addons/delivery/models/delivery_carrier.py", 231, 237, "`toggle_prod_environment` and `toggle_debug` read the current value to write its opposite. Fix: one method per direction, or a method taking the state to reach.")]),
        ("Methods and extension points", "methods-and-extension-points",
         "Logic another module overrides goes in its own small private method; public names are RPC entry points.",
         [(G, "addons/crm/models/crm_lead.py", 382, 386, "`_get_rotting_domain` is a small private hook that the model extends with `super()` and a `Domain`.")]),
        ("Transactions and exceptions", "transactions-and-exceptions",
         "Never `cr.commit()` unless you own the cursor, and justify an unavoidable one; catch specific exceptions over the smallest block.",
         [(B, "addons/crm/models/crm_team.py", 106, 114, "`except Exception` around a domain search: catch the specific exceptions the call raises, over the smallest block."),
          (B, "addons/crm/models/crm_lead.py", 2449, 2466, "Catching an SQL error here can leave the transaction aborted, so later batches fail too. Use a savepoint when recovering from a specific batch error and let unexpected errors propagate. Keep progress commits in the cron path and preserve the caller's transaction in interactive calls."),
          (B, "addons/crm/models/crm_team.py", 554, 556, "Manual assignment reaches this helper as well as cron assignment. If a later batch fails, the manual request has already committed earlier changes. Keep manual requests atomic and use the cron progress API for cron checkpoints.")]),
    ]),
    "examples_fields.md": ("Fields", "odoo-guidelines/guidelines/fields.md", [
        ("Fields", "fields",
         "`_id` / `_ids` suffixes, selective indexes (`btree_not_null` for fields empty on most rows, `trigram` for `like`), `groups` on sensitive fields.",
         [(G, "addons/crm/models/crm_lead.py", 183, 188, "The duplicate lookup searches nonempty values by equality, which fits `index='btree_not_null'`."),
          (G, "addons/crm/models/crm_lead.py", 104, 106, "`index='trigram'` on a field searched with `like`."),
          (G, "addons/crm/models/res_partner.py", 9, 14, "`groups` restricts the sales opportunity count at the field level."),
          (B, "addons/crm/models/crm_lead.py", 146, 146, "Many2one `recurring_plan` without the `_id` suffix. Fix: `recurring_plan_id`."),
          (B, "addons/crm/models/crm_lead.py", 153, 153, "Many2one `company_currency` without the `_id` suffix. Fix: `company_currency_id`.")]),
    ]),
    "examples_controllers.md": ("Controllers", "odoo-guidelines/guidelines/controllers.md", [
        ("Controllers", "controllers",
         "Choose `auth` for the operation and re-decorate route overrides with `@route`.",
         [(G, "addons/mail/controllers/home.py", 8, 13, "An empty `@http.route()` on the override inherits the parent route settings."),
          (B, "addons/crm/controllers/main.py", 13, 22, "The signed email link changes CRM state on GET, against the route rule in `odoo-security`. Have GET render a confirmation and submit the write through an authenticated POST with normal CSRF protection. Preserve the signed-link and record authorization checks.")]),
    ]),
    "examples_xml.md": ("XML views, actions and data", "odoo-guidelines/guidelines/xml.md", [
        ("Views, actions and data records", "views-actions-and-data-records",
         "`id` before `model` on a record; `<odoo noupdate=\"1\">` instead of `<data noupdate=\"1\">` when the whole file is noupdate; xml id patterns `<model>_view_<type>`; prefer `<menuitem>`.",
         [(G, "addons/crm/views/crm_lead_views.xml", 3, 5, "`<record id=... model=...>`: `id` first."),
          (B, "addons/crm/views/crm_lead_views.xml", 1018, 1022, "`<record model=... id=...>`: `id` must come before `model`."),
          (G, "addons/crm/data/crm_stage_data.xml", 1, 2, "Whole file is noupdate: `noupdate=\"1\"` on `<odoo>`."),
          (B, "addons/crm/data/crm_team_data.xml", 1, 2, "`<odoo><data noupdate=\"1\">` for a file that is entirely noupdate: set it on `<odoo>` and drop `<data>`."),
          (G, "addons/crm/views/crm_menu_views.xml", 9, 14, "`<menuitem>` sugar tag instead of a raw `ir.ui.menu` record."),
          (G, "addons/crm/views/crm_lead_views.xml", 3, 3, "View id `<model>_view_<type>` pattern: `crm_lead_view_form`."),
          (G, "addons/crm/views/crm_team_views.xml", 123, 127, "The CRM view uses the same local id as the parent in `sales_team` and adds `.inherit.crm` to the view name."),
          (G, "addons/crm/views/crm_lead_templates.xml", 1, 4, "The `<template>` shorthand declares the lead creation message.")]),
        ("Anchor view inheritance on names, never on position", "anchor-view-inheritance-on-names-never-on-position",
         "Anchor on a stable `name`; never on document position.",
         [(G, "addons/crm/views/crm_team_views.xml", 128, 130, "Shorthand form: matches the field by name."),
          (G, "addons/crm/views/crm_team_views.xml", 180, 183, "xpath anchored on `@name`."),
          (B, "addons/crm/views/crm_team_views.xml", 140, 140, "`//form/*[1]` anchors on position: breaks when the parent view reorders. Fix: anchor on a named element of the parent.")]),
    ]),
    "examples_reports.md": ("QWeb reports", "odoo-guidelines/guidelines/reports.md", [
        ("QWeb PDF reports", "qweb-pdf-reports",
         "Supply the document keys a custom report needs and place `t-lang` on the node that calls the translated template.",
         [(G, "addons/account/report/account_invoice_report.py", 162, 178, "`_get_report_values` returns `doc_ids`, `doc_model` and `docs` itself."),
          (G, "addons/account/views/report_invoice.xml", 643, 652, "The invoice calls its document template with `t-lang` set to the customer's language.")]),
    ]),
    "examples_security.md": ("Access rights", "odoo-guidelines/guidelines/security.md", [
        ("Access rights", "access-rights",
         "`ir.access.csv` rows: permissions with a group are OR-ed, group-less rows are restrictions on everyone; multi-company models need a group-less company restriction; never grant c/u/d to everyone, portal or public.",
         [(G, "addons/crm/security/ir.access.csv", 1, 5,
           "Permission rows with a group and an `operation` subset (`crud`, `cru`), a row restricted by `domain`, and the group-less multi-company restriction `crm_lead_company_rule` with `company_ids + [False]`.")]),
    ]),
    "examples_performance.md": ("Performance", "odoo-guidelines/guidelines/performance.md", [
        ("Batch ORM calls", "batch-orm-calls",
         "One ORM call for the whole collection; no `search`, `search_count`, `_read_group` or `create` inside a loop over records.",
         [(G, "addons/crm/models/crm_team.py", 77, 84, "One grouped `_read_group`, then a dict lookup per record."),
          (B, "addons/crm/wizard/crm_merge_opportunities.py", 46, 56, "Each wizard can issue two queries. Batch the candidate teams across users and reuse the results for membership and fallback."),
          (B, "addons/crm/models/crm_lead.py", 1060, 1064, "Calling `_stage_find` on the same `self` for each lead repeats the search and offers stages from other teams in the batch. Fetch candidate stages once and group them by team before choosing a stage for each lead.")]),
        ("Use search_fetch when the domain and the rules are simple", "use-search_fetch-when-the-domain-and-the-rules-are-simple",
         "Use `search_fetch(domain, fields)` for known fields when the domain and access rules are simple.",
         [(G, "odoo/addons/base/models/res_partner.py", 622, 626, "One query selects companies by `partner_id` and fetches the field that the following loop reads."),
          (N, "addons/crm/models/res_partner.py", 16, 21, "Prefetches `parent_id` when fetching candidate contacts for the hierarchy walk. Check the plan with the actual partner rules before applying this pattern to a complex hierarchy or domain.")]),
        ("Do not read an x2many that grows without bound", "do-not-read-an-x2many-that-grows-without-bound",
         "Do not read messages, followers, members or logs to count or test them; ask the comodel with `search_count(..., limit=...)`.",
         [(B, "addons/crm/models/crm_lead.py", 1117, 1119, "This threshold loads every message ID. Use `search_count(..., limit=25)` on `mail.message` with the lead's model and ID and the field domain excluding `user_notification`. Match the field's `bypass_search_access` for this count.")]),
        ("Performance conventions", "performance-conventions",
         "Apply domain predicates in the query where possible and index repeated lookups with a set or dictionary.",
         [(G, "addons/crm/models/res_partner.py", 30, 39, "A set of contact IDs makes repeated membership checks cheap while walking the parent hierarchy."),
          (B, "addons/crm/models/crm_team.py", 134, 145, "Each scoring frequency scans the candidate rows again. Index the existing rows by `(variable, value)` and update the lookup as rows are created or merged.")]),
    ]),
    "examples_tests.md": ("Tests", "odoo-guidelines/guidelines/tests.md", [
        ("Tests", "tests",
         "Tag exactly one of `at_install` / `post_install`; start from `BaseCommon`; build shared records in `setUpClass`; `assertQueryCount` only in dedicated performance tests; `mute_logger` for expected errors; every test file imported from `tests/__init__.py`.",
         [(G, "addons/crm/tests/test_crm_ui.py", 8, 9, "`@tagged('post_install', '-at_install')` on an `HttpCase`."),
          (B, "addons/crm/tests/test_digest.py", 12, 13, "`at_install` with only a `# LEGACY at_install` comment: the guideline asks for a comment that justifies why the test must run before other modules load."),
          (G, "addons/sales_team/tests/common.py", 1, 20, "A common test class built on `BaseCommon`, with shared records built once in `setUpClass`."),
          (G, "addons/mail/tests/test_ir_ui_menu.py", 147, 152, "The menu performance test warms the cache and measures the query count for the two named users."),
          (N, "addons/crm/tests/test_performances.py", 57, 61, "A dedicated performance test scopes the query budget to a sales user and warms one cache entry. Use the framework's `@warmup` and `@users` for new query-count tests."),
          (G, "addons/crm/tests/__init__.py", 4, 21, "The package imports every `test_*.py` module so the runner can discover the classes.")]),
        ("Freeze the cursor time with mock_datetime_and_now", "freeze-the-cursor-time-with-mock_datetime_and_now",
         "Use `mock_datetime_and_now` when a test depends on both Python time and the transaction timestamp.",
         [(G, "addons/crm/tests/test_crm_lead.py", 1024, 1035, "The rotting test creates leads and flushes their stage timestamps with both clocks fixed to the same date.")]),
        ("Check a JSON-RPC call by its result, never by its status", "check-a-json-rpc-call-by-its-result-never-by-its-status",
         "Use `make_jsonrpc_request` and assert on its result or expected exception.",
         [(G, "addons/mail/tests/test_mail_poll.py", 24, 37, "The poll test uses the returned ID to verify the created record. An RPC error raises before a result can be asserted.")]),
        ("Run the postcommit hooks a test depends on", "run-the-postcommit-hooks-a-test-depends-on",
         "Run relevant hooks through a committing test cursor or flush and run them on the test cursor in registry test mode.",
         [(N, "addons/mail/tests/discuss/test_discuss_channel_last_interest.py", 180, 189, "The test runs the queued hook in registry test mode so the hook's cursor can see the test data. This hook is already queued. For code that queues hooks during precommit, flush and clear the cache before running the queue.")]),
        ("Clear the cache before acting as a restricted user", "clear-the-cache-before-acting-as-a-restricted-user",
         "Invalidate cached values before acting as a restricted user or company. Odoo's `assertRaises(AccessError)` already clears the cache before its block.",
         [(G, "addons/crm/tests/test_crm_lead_multicompany.py", 245, 251, "The negative-access assertion clears the cache before a sales manager from the other company attempts to read the lead.")]),
    ]),
    "examples_comments.md": ("Comments and messages", "odoo-guidelines/guidelines/comments.md", [
        ("Plain ASCII punctuation in comments and messages", "plain-ascii-punctuation-in-comments-and-messages",
         "ASCII punctuation only in comments, docstrings, user-facing strings and commit messages: no em dash, en dash, curly quotes or the ellipsis character.",
         [(B, "addons/crm/models/crm_lead.py", 1119, 1119, "Em dash in a translatable string. Fix: `'Phew, that took some effort, but you nailed it. Good job!'`."),
          (B, "addons/crm/models/crm_lead.py", 1181, 1181, "Curly apostrophe in a translatable string. Fix: `didn't`.")]),
        ("Comment a deviation the requirements force", "comment-a-deviation-the-requirements-force",
         "Name the guideline and the requirement that forces a deviation in a comment next to the code.",
         [(N, "addons/mail/models/mail_thread.py", 1151, 1159, "The comment points to the stable fix that required a context-based duplicate-query workaround and says when to remove it. For a new deviation, also name the guideline it departs from.")]),
    ]),
    "examples_web_assets.md": ("Web: assets", "odoo-web-guidelines/guidelines/assets.md", [
        ("Assets", "assets",
         "Ship page resources with the addon. Put readable third-party libraries under `static/lib/`.",
         [(G, "addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js", 38, 43,
           "The lead-sourcing icon is served from the CRM addon. Its image is tracked in the same revision."),
          (B, "addons/crm/static/src/components/promote_mail_plugins_dialog/promote_mail_plugins_dialog.xml", 29, 39,
           "The Gmail and Outlook button images depend on a CDN. Ship the icons with the addon and keep the marketplace URLs as navigation links.")]),
    ]),
    "examples_web_javascript.md": ("Web: JavaScript", "odoo-web-guidelines/guidelines/javascript.md", [
        ("Organize files by feature, not by type", "organize-files-by-feature-not-by-type",
         "One folder per feature holding its component, template and styles.",
         [(T, "addons/crm/static/src/components/team_switcher", None, None, "`team_switcher/` holds the component and its template together.")]),
        ("End a sort comparator on a unique key", "end-a-sort-comparator-on-a-unique-key",
         "A comparator that can see equal values ends on a unique key, usually `id`.",
         [(G, "addons/mail/static/src/core/web/activity_list_popover.js", 38, 38, "Comparator ends with `|| a.id - b.id`."),
          (N, "addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js", 178, 180, "The built-in sequences are distinct. If an extension introduces a tie, JavaScript preserves input order within it. Use the template's `moduleXmlId` key as a tiebreaker for lists that allow duplicate sequences.")]),
        ("Batch RPCs", "batch-rpcs",
         "Send one request for a collection and combine dependent server operations when they can execute together.",
         [(G, "addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js", 133, 145,
           "One `searchRead` fetches metadata for all module names. The loop consumes the returned records."),
          (B, "addons/crm/static/src/views/crm_form/crm_pls_tooltip_button.js", 44, 57,
           "The tooltip RPC recomputes and writes probability, then a separate reload fetches it. Return the updated form data with the tooltip payload where the client can apply it safely. Keep the initial save when pending form edits affect the computation.")]),
        ("Avoid getters", "avoid-getters",
         "Write a plain function (or an Owl `computed`) instead of a getter.",
         [(G, "addons/crm/static/src/views/crm_search_model.js", 8, 10, "The selected team is derived with `computed` from the reactive team list and selected ID."),
          (B, "addons/crm/static/src/components/team_switcher/team_switcher.js", 25, 43, "The getters hide computations behind property reads. Use a method for an explicit operation or `computed` for derived reactive state.")]),
        ("Avoid patching JavaScript code", "avoid-patching-javascript-code",
         "`patch` is strongly discouraged inside Odoo; design an extension point instead.",
         [(B, "addons/crm/static/src/activity_menu_patch.js", 1, 6, "`patch(ActivityMenu.prototype, ...)` in core code.")]),
        ("Use `window` members directly, not the `browser` object", "use-window-members-directly-not-the-browser-object",
         "Write `localStorage`, `setTimeout`... without the `browser.` prefix; only `location` is imported from `@web/core/browser/browser`.",
         [(B, "addons/crm/static/src/views/crm_search_model.js", 153, 153, "`browser.localStorage.getItem(...)`. Fix: `localStorage.getItem(...)`, and drop the import."),
          (B, "addons/crm/static/src/views/crm_search_model.js", 1, 1, "Remove the deprecated import once the remaining `browser.localStorage` calls use `localStorage` directly.")]),
        ("Use the Owl 3 hooks, not the Owl 2 compatibility ones", "use-the-owl-3-hooks-not-the-owl-2-compatibility-ones",
         "Use `useOnChange` for selected reactive dependencies and a signal reference for DOM access.",
         [(G, "addons/web/static/src/core/user_switch/user_switch.js", 10, 24,
           "The callback focuses a button when the root element becomes available. The dependency function tracks the signal reference, and optional chaining handles its initial null value.")]),
        ("Order concurrent calls with the concurrency helpers", "order-concurrent-calls-with-the-concurrency-helpers",
         "Use `KeepLast` when only the latest response matters and `Mutex` when each operation must run in order.",
         [(G, "addons/web/static/src/views/graph/graph_model.js", 133, 137,
           "`KeepLast` lets only the current graph request update data points and metadata."),
          (B, "addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js", 120, 130,
           "The opened flag is set before async initialization finishes. A second click can open the dropdown without module metadata, and a rejected first load leaves initialization marked as complete. Guard initialization with a shared in-flight promise and allow retries after failures.")]),
        ("JavaScript formatting", "javascript-formatting",
         "Use the Odoo ESLint configuration for four spaces, double quotes, semicolons and 100 columns.",
         [(G, "addons/crm/static/src/views/check_rainbowman_message.js", 1, 9,
           "A short helper follows the configured indentation, quotes and statement terminators."),
          (B, "addons/crm/static/src/views/crm_form/crm_pls_tooltip_button.js", 30, 36,
           "The popover options mix single and double quotes and omit the trailing comma. Follow the formatter on touched lines and preserve the stable branch's surrounding style.")]),
    ]),
    "examples_web_templates.md": ("Web: templates", "odoo-web-guidelines/guidelines/templates.md", [
        ("Give every icon `role=\"img\"` and a label or `aria-hidden`", "give-every-icon-roleimg-and-a-label-or-aria-hidden",
         "An icon element carries `role=\"img\"` and `aria-hidden=\"true\"` (decorative) or an `aria-label`.",
         [(G, "addons/crm/views/utm_campaign_views.xml", 22, 22, "Icon with `role=\"img\"` and an `aria-label`."),
          (G, "addons/crm/views/crm_team_views.xml", 271, 271, "Icon with `role=\"img\"`, `aria-label` and `title`."),
          (B, "addons/crm/views/crm_lead_views.xml", 407, 407, "Icon with only a `title`: no `role=\"img\"`, no `aria-label` or `aria-hidden`."),
          (B, "addons/crm/static/src/views/crm_form/crm_pls_tooltip_button.xml", 71, 73, "The link text already names the action. Give its decorative icon `role=\"img\"` and `aria-hidden=\"true\"`."),
          (B, "addons/crm/views/crm_lead_templates.xml", 9, 9, "Decorative icon without `role=\"img\"` and `aria-hidden=\"true\"`.")]),
    ]),
    "examples_web_scss.md": ("Web: SCSS", "odoo-web-guidelines/guidelines/scss.md", [
        ("SCSS and CSS", "scss-and-css",
         "Prefix classes with `o_<module>`, no `id` selectors, flat class names, 4-space indent.",
         [(G, "addons/crm/static/src/scss/crm_team.scss", 1, 11, "`o_crm_...` prefixed, flat class names, 4-space indent."),
          (B, "addons/crm/static/src/scss/crm.scss", 1, 14, "`crm_lead_merge_summary`, `crm_quick_create_opportunity_form_group`, `crm_revenues`: classes without the `o_crm` prefix.")]),
    ]),
    "examples_web_tests.md": ("Web: tests", "odoo-web-guidelines/guidelines/tests.md", [
        ("Pair every absence check with a positive one", "pair-every-absence-check-with-a-positive-one",
         "Prove the relevant UI state before checking for absence. If the element should never appear, wait one more animation frame after the positive evidence.",
         [(G, "addons/crm/static/tests/crm_team_switcher.test.js", 239, 247, "The team switcher is visible on Pipeline. After navigating to Leads, the test confirms the new breadcrumb before checking that the switcher is gone."),
          (B, "addons/crm/static/tests/crm_rainbowman.test.js", 362, 365, "The absence assertion runs before the mock-step assertion. First verify the save changed the UI to the expected stage, wait a frame for effects, then assert that no reward was rendered.")]),
        ("Freeze the time when a test meets a timer", "freeze-the-time-when-a-test-meets-a-timer",
         "A Hoot test that triggers a debounced or delayed call calls `freezeTime()` then `advanceTime`.",
         [(G, "addons/mail/static/tests/discuss/call/call_surface_stability.test.js", 645, 658, "The test freezes the clock before Alice stops talking and advances to one millisecond before the timer expires. The roster is still unchanged at that boundary.")]),
    ]),
}


def git_show(odoo: Path, path: str) -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(odoo), "show", f"{COMMIT}:{path}"], capture_output=True, encoding="utf-8", check=True
    ).stdout
    return out.splitlines()


def lang(path: str) -> str:
    return {"py": "python", "xml": "xml", "js": "js", "scss": "scss", "csv": "csv"}.get(path.rsplit(".", 1)[-1], "")


def render_entry(odoo: Path, entry) -> str:
    kind, path, a, b, note = entry
    if kind == T:
        names = subprocess.run(
            ["git", "-C", str(odoo), "ls-tree", "--name-only", f"{COMMIT}:{path}"],
            capture_output=True, text=True, check=True,
        ).stdout.split()
        names = [n for n in names if not n.endswith(".pyc") and n != "__pycache__"]
        return f"**Layout** `{path}/`: {note}\n\n```\n" + "\n".join(names) + "\n```\n"
    lines = git_show(odoo, path)
    if not 1 <= a <= b <= len(lines):
        sys.exit(f"{path}: invalid range {a}-{b} ({len(lines)} lines)")
    body = "\n".join(lines[a - 1 : b])
    where = f"{path}:{a}" if a == b else f"{path}:{a}-{b}"
    label = {"good": "Good", "bad": "Violation", "note": "Observed"}[kind]
    print(f"  {kind:4} {where}: {lines[a - 1].strip()[:70]}")
    return f"**{label}** `{where}`: {note}\n\n```{lang(path)}\n{body}\n```\n"


def guideline_anchors(odoo: Path, domain_file: str) -> set[str]:
    anchors = set()
    in_code = False
    for line in git_show(odoo, f"skills/{domain_file}"):
        if line.startswith("```"):
            in_code = not in_code
        elif not in_code and line.startswith("# "):
            heading = re.sub(r"[^a-z0-9_ -]", "", line[2:].lower())
            anchors.add(heading.strip().replace(" ", "-"))
    return anchors


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--odoo", default=str(Path.home() / "src" / "odoo" / "odoo"))
    odoo = Path(ap.parse_args().odoo)
    generated = {}
    for fname, (title, domain_file, sections) in SPEC.items():
        print(fname)
        anchors = guideline_anchors(odoo, domain_file)
        parts = [
            f"# Examples: {title}\n",
            f"Real Odoo 20.0 code (commit `{COMMIT[:11]}`) against `{domain_file}`, which you read whole "
            f"as well. **Good** follows the rule. **Violation** is upstream code that breaks it: "
            f"recognise the pattern, never copy it, never extend it. **Observed** is neither clean "
            f"nor a clear violation. How to read these examples: `../SKILL.md`.\n",
        ]
        for sec_title, anchor, rule, entries in sections:
            if anchor not in anchors:
                sys.exit(f"{domain_file}: section anchor '{anchor}' not found at {COMMIT}")
            link = f"../../{domain_file}#{anchor}"
            parts.append(f"\n## {sec_title}\n\nGuideline: [{sec_title}]({link}). Rule: {rule}\n")
            for entry in entries:
                parts.append(render_entry(odoo, entry))
        generated[fname] = "\n".join(parts).rstrip() + "\n"

    examples = OUT / "examples"
    examples.mkdir(parents=True, exist_ok=True)
    for fname, content in generated.items():
        (examples / fname).write_text(content, encoding="utf-8")


if __name__ == "__main__":
    main()
