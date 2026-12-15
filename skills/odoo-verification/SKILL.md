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
Use `odoo_web` only when verification tooling needs repair.
For browser checks follow the browser skill's prerequisites.

Use the same addon directory throughout. The tools derive `test_<module>` from
it. Check `odoo_module` with `action: "status"` when the initial state is unclear.
It checks PostgreSQL prerequisites and enables missing pg_trgm in an existing
task database. Report missing host packages or privileges you cannot restore
and continue independent checks.

## Verify changes

- For existing addons, install the previous version when possible. Use
  `odoo_module` with `action: "install"` once. Use `odoo_shell` to create
  representative records and read back the values to check after upgrade.
  Pass multiline Python in `code` for full ORM operations. Print results and
  set `user` to the actual user's XML ID for access checks. Code otherwise starts
  as superuser. Pending changes roll back on exit. Commit only intended fixtures.
  Run code before final verification and cover business outcomes in addon tests.
- For uninstall hooks, reinstall behaviour, demo loading or imported standalone
  functions use `odoo_lifecycle` on a disposable install. Use `odoo_js` to
  preview formatting on private copies.
- After each applicable change run `odoo_verify` with the addon directory alone.
  Fix static failures before stacking changes. Avoid reformatting unrelated lines.
- To reproduce a failure or check a fix, use `odoo_test` with a selector such as
  `TestLoan.test_portal_edit` or `hoot`. Use `mode: "upgrade"` for stored fields,
  XML or data changes. Default `run` assumes an up-to-date installed schema.
  Investigate skips. A focused run cannot establish that related workflows pass.
- For manual UI diagnosis use `odoo_server`. Restart after edits and stop it before
  verification or shell calls. Use `odoo_i18n` for translation checks.
- For inbound mail routing, isolate outgoing mail, set up the QA alias, start
  `odoo_server` and pass a synthetic message to `odoo_mailgate`. Stop the server
  and confirm the message landed on the expected record with `odoo_shell`.
- For volume tests use `odoo_populate` with a blueprint and seed or
  `odoo_duplicate` with the model and factor. Compare distributions with
  `odoo_plot_distributions` when designing a blueprint. Use `odoo_neutralize`
  when the scenario needs the installed modules' neutralization SQL.
- For the final `odoo_verify` pass the populated `database` and use `visual: true`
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
