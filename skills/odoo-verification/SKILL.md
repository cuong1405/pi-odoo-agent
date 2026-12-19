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
If the initial state is unclear, inspect the installed modules and PostgreSQL
prerequisites before making changes. Report missing host packages or privileges
you cannot restore and continue independent checks.

## Verify changes

Choose tools, actions and options from their registered descriptions based on
the change, database state and evidence needed. After applicable edits, run
relevant static checks and test the affected behavior. Fix failures before
building on the change. Avoid reformatting unrelated lines.

- **Upgrades.** For existing addons, install the previous version when possible.
  Create representative records, read back the baseline values and verify them
  after a normal upgrade. Reinitialization skips upgrade scripts and reloads
  noupdate data and dependents. Install new addons once available. Test related
  addons together, including behavior across their boundaries.
- **Fixtures and access.** Commit only intended fixtures. Pending shell changes
  roll back on exit. Check access as the actual user since the shell defaults
  to superuser. Assert business outcomes in addon tests.
- **Lifecycle.** Check removal and demo loading on disposable installs. Cover
  reinstall and upgrade scenarios in imported `tests/test_*.py` functions
  decorated with `@standalone` from `odoo.tests`. These run separately from
  ordinary transactional tests. See `odoo.tests.test_module_operations` for helpers.
- **Runtime.** Bring the schema and data up to date before testing. Reproduce
  the failure, check the fix and cover related workflows. Investigate skips.
  Include fresh installation, registry lint, views, assets, demo data, translation
  exports, Hoot or browser checks when relevant.
- **Interactive QA.** Stop the session-owned server before shell calls, tests,
  database changes or verification. For translation checks avoid developer
  modes `xml` and `all`. Verify shipped catalogs on fresh installation and
  populated upgrade without manual imports or forced overwrite.
- **Inbound mail.** Exercise routing with `MailCase.format_and_process()` from
  `odoo.addons.mail.tests.common` or `mail.thread.message_process()`. Mock
  outgoing mail and assert the expected thread or record.
- **Volume and restore checks.** Verify the population blueprint and Faker
  dependency for `fake.*` data. Preview neutralization SQL before applying it
  and check remaining integrations.
- For managed tasks, follow `odoo-review` when prompted, fix findings and rerun
  affected checks. For a combined final check, `odoo_verify` takes all contract `addons` in order
  and the populated `database`. Verify UI actions and outcomes in the browser.
  Screenshot inspection is optional. Compare upgraded records with expected
  outcomes and save review results last. Assert post-upgrade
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
