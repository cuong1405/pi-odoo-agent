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

- Keep `test_<first_module>` through review. For upgrades, install the baseline
  when available. Seed representative data and compare values after upgrade.
- `odoo_shell` defaults to superuser. Uncommitted fixtures roll back.
- Update schema and data. Run focused unit or integration tests with
  `odoo_test` and relevant static checks. Record deferred UI checks.

# Diagnose failures

Read truncated output in the log. Check setup and business expectations.
Trace the first mismatch. Narrow the case before retrying. Fix and rerun.
Replace obsolete expectations only with business evidence. Never weaken assertions to pass.
