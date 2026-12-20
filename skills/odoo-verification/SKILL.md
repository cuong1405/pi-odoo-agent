---
name: odoo-verification
description: Choose focused Odoo checks for each requirement and diagnose failures.
---

# Test business outcomes

- Derive expected results from business requirements. Reuse tests. Skip coverage quotas.
- Test cases the code treats alike but the business distinguishes. Identify the missing fact.
- Pair refusals with valid actions. Catch blanket denials.
- Name the condition, action and expected result. Label cases by decisive input.
- Check preconditions separately. Act as the intended user. Assert each outcome.
- Compare expected and actual values directly. Preserve diffs and tracebacks.
  Add missing actor, input or stage via Python `msg` or HOOT `message`. Omit secrets.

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
