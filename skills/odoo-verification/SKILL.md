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
- Show expected and actual results. Add only missing context and where to inspect.
- Preserve diffs and tracebacks. Omit secrets and full responses.

```python
def test_english_page_preserves_embed_language(self):
    page = "/en/giai-phap-erp-bat-dong-san"
    expected = "/en/stacking-plan-3d?embed=1"
    actual = self._embed_src(page)
    self.assertEqual(
        actual, expected,
        msg=(
            f"GET {page} returned iframe src {actual!r}, expected {expected!r}.\n"
            "The embedded stacking plan must preserve the visitor's language.\n"
            "Check the iframe t-att-src in views/pages/giai_phap_erp_bat_dong_san.xml "
            "and confirm that /en is the English prefix on the test website."
        ),
    )
```

# Verify each requirement

- Keep the primary QA database populated.
- `odoo_shell` defaults to superuser. Uncommitted fixtures roll back.
- Update schema and data. Run relevant static checks. Record deferred UI checks.
- Run only failed and affected test methods. Prefix every class with `:`, even for one method.
  Batch methods in one `odoo_test` call
  with `mode: "run"` and `selector: ":TestLoan.test_confirm,:TestLoan.test_cancel"`.
- Run a whole class only when shared changes make affected methods unclear.
  Skip full suites during implementation.

# Diagnose failures

Read truncated output in the log. Check setup and business expectations.
Trace the first mismatch. Narrow the case before retrying. Fix and rerun.
Replace obsolete expectations only with business evidence. Never weaken assertions to pass.
