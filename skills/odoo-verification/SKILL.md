---
name: odoo-verification
description: Choose focused Odoo checks for each requirement and diagnose failures.
---

# Test business outcomes

- Derive expected results from business requirements. Reuse tests. Skip coverage quotas.
- Test cases the code treats alike but the business distinguishes. Identify the missing fact.
- Pair refusals with valid actions. Catch blanket denials.
- Test one business scenario per test or subtest. Name the condition, action and expected outcome.
- Act as the intended user. Check preconditions separately. Assert each decisive step.
- Make failures self-contained. Show the decisive input, failed step and expected vs actual result.
  Point to the rule or component to inspect. Treat suspected causes as hypotheses.
- Preserve diffs and tracebacks. Add missing context via Python `msg`, HOOT `message` or tour step names. Omit secrets.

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
