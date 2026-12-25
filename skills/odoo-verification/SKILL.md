---
name: odoo-verification
description: Verify Odoo 20 business outcomes, tests, access and upgrades.
---

# Write tests

- Automate repeated workflows. Cover addon defaults, computes, methods and overrides. Skip ordinary ORM behavior and dependency assertions.
- Test success, refusal and boundaries. Check every business consequence. Use `assertRecordValues` for recordsets and `with self.assertRaises(ExpectedError):` for refusals.
- Use literal expectations. Never repeat production calculations. Freeze dates with `@freeze_time("2024-06-01")`. Expect September 1 for three months later.
- Regression? Write the failing test first. Fix, rerun, refactor. During review, rerun without the fix and confirm failure. Review generated tests too.

# Fixtures and access

- Import `tests/test_*.py` in `tests/__init__.py`. Define `test_*` methods on `odoo.addons.base.tests.common.BaseCommon`. Keep Odoo 20's default `post_install` except for install-time checks.
- Create shared fixtures once after `super().setUpClass()`. Never depend on demo data. Each method rolls back to its savepoint.
- BaseCommon class setup and teardown run as OdooBot. Test methods and class recordsets switch to the test user. Default group is `base.group_user`. Never disable access checks with `_test_user_groups = None`.
- Set `_test_user_groups` to a tuple of minimum group XML IDs. Start with one application group. Justify every extra group. Test allowed and denied operations per role.
- Privileged fixture inside a test? Use `Model.sudo().create(vals).with_env(self.env)`. Exercise the flow as the user.

# Run tests

- Use `HttpCase` for routes. Start public. Call `self.authenticate(login, password)` for private routes. Use `self.url_open` or `self.make_jsonrpc_request`.
- Use JS tours for UI and onchanges. Target stable IDs or classes. Call `self.start_tour(url, tour_name, login=user.login)`. Check saved records afterward. Debug with `debug=True, step_delay=2000`.
- During development use `odoo_test` with `:TestOffer` or `:TestOffer.test_accept,:TestOffer.test_refuse`. Run affected dependency tests. Reserve full runs for review and CI. Run costly performance tests separately on populated data.
- Never commit test transactions. Wrap cron calls opening cursors in `with self.registry_test_mode():`. Exercise commit hooks directly. Concurrency requires overlapping transactions.

# Pi workspace checks

- Derive expected values from requirements first. Already correct? Verify. Skip edits.
- Supply `msg=` on every supported assertion. Otherwise use `self.subTest(msg=...)`. State scenario, rule and where to investigate. Include missing expected and actual values. Reject generic messages.
- Exercise real entry points with required roles and data. Follow links to the final response. For absence checks, inject the forbidden value and prove failure.
- External format or protocol? Read the specification. Verify raw output and independent import. Never infer conformance from parser success.
- Independently rerun every check on the final revision. Missing, skipped, conflicting or inconclusive evidence fails the requirement. Record scenario, expected and actual. Never pass on lint or counts alone.

## Upgrades

- Trace standard updates in Community. Run `odoo_migration` prepare, upgrade, check from the shipped revision before adding a migration.
- Add a migration only for a reproduced failure or explicit mandate. Never substitute a same-version update.
- Delete only owned records by stable ID. Never select deletions by label, age or position.
- Seed unrelated records with matching names. Compare IDs and field values before and after. Repeat cleanup. Verify fresh install separately.
