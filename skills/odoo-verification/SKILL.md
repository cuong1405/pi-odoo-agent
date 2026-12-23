---
name: odoo-verification
description: Write, run and review Odoo 20 tests for business flows, access rights, controllers and tours.
---

# Test business outcomes

- Turn repeated manual checks into executable examples. Show the use case, action
  and expected result so others can preserve the flow during refactors and upgrades.
  Weigh the cost of reproducing a complex case against its importance and support.
- For a regression, write a failing test first. Fix the bug, rerun, then refactor.
  During review, verify the test fails without the fix. Review generated tests too.
- Cover your defaults, computations, methods and overrides. Skip ordinary ORM
  reads and writes, automatic fields and assertions owned by dependencies.
- Check all consequences of success. Cover refusals and boundaries with
  `assertRaises` and the expected exception.
- Use concrete expected values. Repeating the implementation's calculation can
  hide the same mistake. For relative dates, freeze today with
  `@freeze_time("2024-06-01")` and expect September 1, 2024 for three months later.

## Failure messages

- Every Python assertion that accepts `msg=` must supply it explicitly. Use the
  context-manager form of `assertRaises`. For helpers without `msg=` such as
  `assertRecordValues`, wrap the check in `with self.subTest(msg=...):`.
- State the scenario, business rule and where to investigate. Include expected
  and actual results when the assertion omits them. Reject generic messages
  and restatements of the comparison during review.

```python
self.assertEqual(
    property_record.buyer_id, offer.partner_id,
    msg=(
        f"After accepting offer {offer.id} on property {property_record.id}, "
        "the buyer must be the partner who made the accepted offer. "
        "Check the buyer_id assignment in action_accept and the offer's partner_id."
    ),
)
```

## Estate examples

- Creating an offer should update the best price. Check the default salesperson.
  Skip the submitted partner, validity and automatic `create_uid`.
- For a property listed at 100,000, reject 80,000 with `ValidationError`.
  Accept 90,000 and check offer status, property status, selling price and buyer.
  Reject a second acceptance with `UserError`.
- In the accounting integration, expect a 5,500 invoice for that sale. Post it
  and check the date the override sets on the property. Accounting covers the
  posted state and Estate covers the selling price. Run affected dependency tests
  too. An override can break accounting for a user without estate access.

# Set up a test class

- Import each `tests/test_*.py` from `tests/__init__.py`. Define `test_*` methods
  on a subclass of `odoo.addons.base.tests.common.BaseCommon`. Its
  `TransactionCase` shares one transaction across the class and rolls back
  each method to its own savepoint.
- Create shared data once in `@classmethod setUpClass` after `super().setUpClass()`.
  Avoid demo data. Use unittest setup and teardown hooks for per-method work.
- Keep Odoo 20's default `post_install` timing to reproduce failures on installed
  databases and catch interactions with later addons. Use `at_install` for
  checks that belong during installation.
- Use `self.env` for the ORM, `self.cr` for database access and `self.registry`
  for patches or new cursors. Use unittest assertions or compare a recordset
  with a list of field dictionaries using `self.assertRecordValues`.

# Use minimum access rights

- Set `_test_user_groups` to a tuple of group XML IDs. Prefer one application
  group, e.g. `('estate.group_own_estate',)`. Set `_test_user_name` for debugging.
  The default group is `base.group_user`. Setting groups to `None` keeps
  administrative access and hides permission failures.
- Class setup and teardown run as OdooBot. Test methods receive the test user's
  environment, including recordsets stored on the class. If a method needs
  privileged setup, use `Model.sudo().create(vals).with_env(self.env)` before
  exercising the flow.
- Check what each role can and cannot do. Distinguish own records, all records
  and master data. An agent may search and read tags while create, write and
  unlink each raise `AccessError`.
- Question cross-application permissions. Implying an accounting group may turn
  every agent into an accountant. Compare the access granted with the cost of
  specific access rules. Treat business-code `sudo()` with care.

# Controllers and tours

- Use `HttpCase`. Requests start public. For private routes call
  `self.authenticate(login, password)` as the least-privileged user.
  Use `self.url_open` for GET or POST with parameters and
  `self.make_jsonrpc_request` for JSON-RPC.
- Prefer a JavaScript tour for website flows and form onchanges. Python `Form`
  simulates the client and can behave differently. Give tour targets a specific
  ID or class when the rendered page is hard to select.
- Prepare records in Python, call
  `self.start_tour("/estate", "estate_buy_on_portal", login=buyer.login)`,
  then check the resulting records. For interactive debugging, pass
  `debug=True, step_delay=2000` to watch each step.

# Run tests

- During development, use `odoo_test` with a focused class or method.
  Odoo's `--test-tags` accepts comma-separated selections. For example,
  `:TestOffer`, `:TestOffer.test_accept` or `:TestOffer.test_accept,:TestOffer.test_refuse`.
- Save full runs for CI. Installing or updating with `--test-enable` can run
  the addon's tests and its dependencies, making feedback slow.
- Run expensive performance tests occasionally on a populated database.

# Transactions

- Never commit the test transaction. For a cron opening its own cursor,
  use `with self.registry_test_mode():` to contain commits. This usually
  removes the need to patch commit. Exercise precommit or postcommit hooks
  directly when those are the behavior under test.
- Concurrency needs overlapping transactions. Registry test cursors share
  the underlying transaction.

[Odoo Experience talk](https://www.youtube.com/watch?v=scTuXEvuQGE)
· [Speaker's estate examples](https://github.com/tfr-odoo/testing-odoo-oxp-2026)
