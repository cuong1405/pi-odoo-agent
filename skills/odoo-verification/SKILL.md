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

Use the applicable test sections of `odoo-guidelines` or `odoo-web-guidelines`
and matching examples. For access decisions also read `odoo-security`. Trace the
actual action through its callers and overrides with `git grep`. Check what the
user can see or change under their own access rights. For UI requirements follow
[`odoo-browser-tests`](../odoo-browser-tests/SKILL.md). Backend logic alone needs
no new visual test.

## Check prerequisites

Before the first applicable run, check the configured Odoo virtualenv, Ruff for
Python changes, and the installed verification tooling. Install missing Python
packages with the workspace's `uv pip install` command when permitted. If the
isolated lint tooling is missing or stale, use the documented setup script
outside Pi where available. For browser checks, follow the browser skill's
prerequisites.

Before database verification, use the connection and role from `odoo.conf`.
Before the first install, use the query below on an existing task database or
the configured PostgreSQL maintenance database to check whether the server
provides `pg_trgm`. Also check `unaccent` availability if enabled in Odoo's
config. Run the query on the task database itself to confirm activation before
upgrading it or running its tests.

```sql
SELECT name, default_version, installed_version
FROM pg_available_extensions
WHERE name = 'pg_trgm';
```

A missing row means the PostgreSQL server needs the extension files. A row
with a null `installed_version` means the server provides the extension and it
still needs enabling in that database. If `pg_trgm` is inactive on the task-owned
`test_<module>` database, run `CREATE EXTENSION IF NOT EXISTS pg_trgm;` there
using the configured role. Recheck activation and continue without waiting for
a separate request. Check the fresh install log for extension setup warnings.

If a required host package or database privilege is missing and you cannot
restore it within the workspace's permissions, report the exact blocker and
continue independent checks. Keep database changes within task-owned test
databases and protect `pouet`.

## Verify changes

- After each applicable change run `odoo_verify` with the addon directory. Fix
  static failures before stacking changes. Avoid reformatting unrelated lines.
- Install once on the task database without demo data. Populate representative
  records before the upgrade and note the values that must survive or change.
  Where an existing addon is being upgraded, create those records under the
  previous version when possible. Keep the database through review.
- For full verification pass the installed task database as `database`. Compare
  the upgraded records against the expected values. Confirm the relevant tests
  actually ran, investigate skips and check any outcomes the suite leaves open.
  Follow the review request for the final run.
- For interactive work record the server PID. Restart your server after addon,
  asset or view changes so the browser sees the latest code. Keep development
  reload options out of verification runs.

For installation and focused failure reproduction, use the workspace command
with a unique log path for each foreground run.

```bash
~/src/odoo/.venv/bin/python ~/src/odoo/odoo/odoo-bin --config="$HOME/src/odoo/config/odoo.conf" \
  -d test_<module> <ops> --stop-after-init --logfile="$HOME/src/odoo/log/<unique>.log"
```

Use `-i <module> --without-demo` to install. For a focused rerun use
`-u <module> --test-enable --test-tags '/<module>:TestClass.test_method' --log-handler=:INFO`.
Check the exit status and fresh log for one successful, nonempty `odoo.tests.result`
and investigate module errors, tracebacks or unexpected warnings. A focused run
does not establish that other workflows still pass.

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
commit hashes, commands, log paths and final test result. Drop the task database
after successful review and stop your server.
