---
name: odoo-verification
description: Choose focused Odoo checks for each requirement and diagnose failures.
---

# Test business outcomes

- Identify the defect each test must catch. Derive expectations from business rules.
  Reuse tests. Skip coverage quotas.
- One scenario per test or subtest. Name the condition, action and expected outcome.
  Vary the decisive input. Pair refusals with valid actions.
- Check preconditions. Act as the intended user. Assert each decisive outcome.
  Allow any implementation that satisfies the requirement.
- Bound loops, waits and retries before reproducing a hang. Fail on stalled progress.
- When practical, confirm the same test fails for the intended reason before the fix
  and passes afterward.
- Show the decisive input, failed step, expected and actual results, and rule to inspect.
  Preserve diffs and tracebacks. Omit secrets.

# Verify each requirement

- Keep the primary QA database populated through review.
- `odoo_shell` defaults to superuser. Uncommitted fixtures roll back.
- Update schema and data. Run relevant static checks. Record deferred UI checks.
- Run only failed and affected test methods. Batch them in one `odoo_test` call
  with `selector: "tags::TestLoan.test_confirm,:TestLoan.test_cancel"`.
- Run a whole class only when shared changes make affected methods unclear.
  Save the full suite for final review.

# Test migrations

Use `migration: true` throughout.

1. `odoo_module` install with `baseline: true`.
2. `odoo_shell` with `baseline: true`. Seed business scenarios. Commit fixtures with `env.cr.commit()`.
3. `odoo_db` dump the seeded baseline ZIP.
4. `odoo_module` upgrade with current code. Omit `baseline`.
5. Check installed versions, migration logs and business outcomes.
6. Retry from the ZIP. Drop the migration database, load the ZIP, repeat steps 4–5.

# Diagnose failures

Read truncated output in the log. Check setup and business expectations.
Trace the first mismatch. Narrow the case before retrying. Fix and rerun.
Replace obsolete expectations only with business evidence. Never weaken assertions to pass.
