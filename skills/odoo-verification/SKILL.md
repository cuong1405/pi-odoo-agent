---
name: odoo-verification
description: Choose focused Odoo checks for each requirement and diagnose failures.
---

# Write tests that explain failures

Derive expected results from business requirements. Reuse relevant tests.
Choose a case that would fail if the behavior broke, including a nearby
valid case when a blanket refusal could pass. Avoid coverage targets.

- Name the action, condition and expected outcome. Label parameterized cases
  with the input that changes the result.
- Check critical preconditions separately. Exercise the real business action
  as the intended user. Assert each meaningful outcome at the point it occurs.
- Compare actual values directly with expected values. Preserve native diffs
  and tracebacks. Use Python `msg` or HOOT matcher `message` to supply missing
  context such as the actor, input or stage. Keep sensitive data out of logs.

Keep the decisive facts together in the failure output.

```text
test_image_502_after_text_acceptance_reports_unknown_image_outcome
Text accepted, image HTTP 502. Expected image outcome 'unknown', got 'rejected'.
```

# Prepare the database

Use registered Odoo tools with absolute addon paths. Keep the shared
`test_<first_module>` database through review. For upgrades, install the
baseline when possible, create representative records and capture their values.
Use the actual user's permissions. `odoo_shell` defaults to superuser and
rolls back uncommitted fixtures.

# Per requirement

- Bring the schema and data up to date. Use `odoo_test` with a focused
  selector for affected unit or integration tests. Run relevant static checks.
- Keep browser checks for final review unless a UI defect needs earlier
  browser diagnosis. For UI-only work, record what remains to be verified.

# Diagnose the first mismatch

Read the saved log if tool output is truncated. Check setup and the expected
outcome against the requirement. Trace the first unexpected value from the
last passing step. If the cause is unclear, narrow the case or improve the
diagnostic before retrying. Fix the cause and rerun the focused scenario.
Correct obsolete expectations only with business evidence. Never weaken
an assertion to get a pass.
