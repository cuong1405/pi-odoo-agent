---
name: odoo-verification
description: >-
  Use when implementing or reviewing Odoo 20 addons, designing business tests,
  preparing populated upgrades, or investigating failed Python, Hoot or UI checks.
  Connect the task's acceptance checks to observable user outcomes.
---

# Verify Odoo business behavior

## Choose the scenario

Start with the requirement's actor, records, company and initial state. Exercise the
action the user takes and assert the outcome they rely on. Cover the common workflow
first, then the boundary or failure that could break it. Check what would happen
without the change. A source match, a method call or a test count cannot prove the
outcome.

For example, if portal users may edit drafts but cannot edit confirmed loans, first
establish that the portal user can edit their own draft. Try the same change after
confirmation, check the expected refusal and verify that the stored values stayed
intact. A blanket denial would fail the draft case. Use only permissions supported
by the task and actual record rules.

Use the applicable test sections of `odoo-guidelines` or `odoo-web-guidelines`.
For access decisions also read `odoo-security`. Trace the
actual action through its callers and overrides with `git grep`. Check what the
user can see or change under their own access rights. For UI requirements follow
[`odoo-browser-tests`](../odoo-browser-tests/SKILL.md). Backend logic alone needs
no new visual test.

## Check prerequisites

Use the dedicated Odoo tools directly. Check framework APIs in the checkout.
For missing dependencies, report the exact error and the host command
`bash tools/setup_odoo.sh` from the Pi setup repository. It installs missing
packages and refreshes stale checks. Use `--check` for diagnosis only.
Setup runs outside Pi. Continue checks that can run independently.
For browser checks follow the browser skill's prerequisites.

Pass `addons` as an array of absolute module directories, even for one addon.
The first contract path selects the shared `test_<module>` database. Focused
calls may select a subset. Use one entry for a test file, catalog import or
pre-upgrade scripts. Check dependency roots in `/home/ubuntu/src/odoo/config/odoo.conf`
under `addons_path`.
Check `odoo_module` with `action: "status"` when the initial state is unclear.
Pass only `addons` and `action` for `status` or `list`.
It checks PostgreSQL prerequisites without changing the database.
Report missing host packages or privileges you cannot restore
and continue independent checks.

## Verify changes

- For existing addons, install the previous version when possible. Use
  `odoo_module` with `action: "install"` for the existing addons together.
  Let Odoo resolve dependency order. For related addons include a test of the
  behavior across their boundary. Install new modules once they exist. Use `odoo_shell` to create
  representative records and read back the values to check after upgrade.
  Pass multiline Python in `code` for full ORM operations. Print results and
  set `user` to the actual user's XML ID for access checks. Code otherwise starts
  as superuser. Pending changes roll back on exit. Commit only intended fixtures.
  Run code before final verification and cover business outcomes in addon tests.
  Use a normal `upgrade` to check preservation. `reinit` skips upgrade scripts
  and reloads noupdate records and dependent modules. Reserve it for debugging.
- For removal or demo loading use `odoo_module` with `uninstall` or
  `force-demo` on a disposable install. Test reinstall and upgrade behavior
  in imported `tests/test_*.py` functions using `@standalone` from `odoo.tests`.
  Import lifecycle helpers from `odoo.tests.test_module_operations` as needed.
  Use `odoo_test` with `mode: "standalone"` and an optional tag in `selector`. These tests
  run outside ordinary transactions on a fresh install. Check them separately.
  For focused Python checks use `odoo_source` with `python-lint-diff` or
  `python-lint-all`.
  Use `odoo_source` to preview JS formatting or source migrations on private copies.
- After applicable edits run `odoo_source` with `action: "check-diff"` for static checks.
  Fix static failures before stacking changes. Avoid reformatting unrelated lines.
- To reproduce a failure or check a fix, use `odoo_test` with a selector such as
  `TestLoan.test_portal_edit` or `hoot`. Use `mode: "upgrade"` for stored fields,
  XML or data changes. Default `run` assumes an up-to-date installed schema.
  Set `selector` to `tests/test_loan.py` for one file or `tags:standard:TestLoan,-slow`
  for scoped include and exclude expressions. Enable `screencasts` for browser reproduction when useful.
  Investigate skips. A focused run cannot establish that related workflows pass.
- For manual UI diagnosis use `odoo_server` with `action: "start"`. Use
  `action: "stop"` before testing, shell calls, database changes or verification.
  For translation QA, omit developer modes `xml` and `all`. Use `odoo_i18n`
  to export terms or activate languages. Prove shipped catalogs load on a fresh
  install and populated upgrade without manual imports or forced overwrite.
- For inbound mail routing, import `MailCase` from
  `odoo.addons.mail.tests.common`. Use `format_and_process()` with the addon
  target model or call `self.env['mail.thread'].message_process()` directly.
  Mock outgoing mail, assert the expected thread or record and run the addon
  test with `odoo_test`.
- For volume tests use `odoo_populate` with `generate` and a blueprint, `resume`
  for an interrupted session or `duplicate` with models and factors. Confirm
  that `populate` has loaded the blueprint and Faker is available for `fake.*`.
  Use `prepare` to install the QA dependency or rescan blueprints.
  Use `odoo_db` with `action: "neutralize"` and `args: ["--stdout"]` to inspect the installed
  modules' SQL before applying it without that flag.
- During implementation use `odoo_test` with `mode: "registry"` for fresh installation,
  registry lint, views, assets, demo data and translation export. Use `mode: "suite"`
  for a populated upgrade, addon tests, Hoot and visual tests. Add `visual: true`
  to require screenshots. Choose the checks relevant to the change.
- Only after the review gate fires, follow `odoo-review`, fix findings and rerun
  affected checks. Then run `odoo_verify` with all contract `addons` in order,
  the populated `database` and `visual: true`
  for UI requirements. Compare the upgraded records with expected outcomes,
  inspect required images and save review results last. Assert post-upgrade
  outcomes in addon tests. Any shell call or upgrade requires fresh verification.

## Use failures to guide the next fix

Name tests for the behavior. Distinguish parameterized cases. Preserve native
values, diffs and tracebacks. Add missing context through Python's `msg` or Hoot's
matcher `message` option. Include the action, relevant inputs, actor and expected
and actual outcomes. For UI failures identify the step, selector and relevant
RPC result or rendered state. Check prerequisites separately when setup failures
could look like a business failure.

Read the first relevant failure block. Compare the observed result with the
original check. Decide whether the implementation is wrong, the test assumes
an unstated rule or the requirement needs interpretation. Explain any corrected
expectation in the commit using the requirement. Never skip or delete a test,
broaden an exception or loosen a matcher to silence a failure. After two failed
fix attempts, reopen the applicable guidelines and source and change approach.

After a fix, rerun the affected scenario and check related workflows. Record the
observed business outcome against its requirement ID in the existing review.
Report the review score, checks and evidence, assumptions, unresolved issues,
commit hashes and final test result. Reference the verification report for commands
and logs. Keep the task database through review. Use `odoo_db` for cleanup only
after successful review.
