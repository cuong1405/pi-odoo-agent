---
name: odoo-verification
description: Diagnose Odoo 20 failures. Verify business outcomes, access, browser behavior and upgrades.
---

# FAILURE → STOP EDITING

1. Read the failing test, helpers, fixtures, full traceback and logs. Reproduce with `odoo_test`. Record role, company, input, expected and actual results.
2. Follow the AGENTS.md source checks. Trace each `super()` call from the failing entry point.
3. Use `odoo_shell` as the failing user. Check loaded overrides, method resolution, groups, companies, context, records and computed values. Locate the FIRST divergence from the requirement.
4. Prove the cause with source and runtime evidence. Distinguish addon defect, bad fixture, wrong expectation and environment failure.
5. Fix ONLY the proven cause. Rerun the failing case first, then affected workflows and dependency tests.

**No proof → NO FIX.** NEVER patch from an error message, weaken assertions, skip failures or elevate the tested user to get green.

# ASSERTIONS MUST DIRECT INVESTIGATION

- EVERY supported assertion → `msg=`. Otherwise wrap in `self.subTest(msg=...)`.
- State scenario, violated rule and investigation target. Name the model, method, field or route to trace. Add expected and actual values missing from native output.
- NEVER repeat the assertion, guess the cause, prescribe a fix or print secrets and private data.
- Example → `msg="Anonymous recipient with a valid link must receive the VCF. Trace /vcard dispatch and employee selection."`

# PROVE THE TEST WORKS

- Regression → prove failure BEFORE fixing. During review, confirm failure without the fix on an isolated baseline.
- Derive literal expectations from approved requirements. NEVER copy production calculations. Use `assertRecordValues` and `with self.assertRaises(ExpectedError, msg=...)`.
- Follow links to the final response. External formats → read the spec, inspect raw output and import independently.
- Set `_test_user_groups` to a tuple of minimum group XML IDs. Justify each extra group. NEVER set it to `None`.
- Privileged fixture → `Model.sudo().create(vals).with_env(self.env)`. Exercise as the user.
- Concurrency → overlap transactions.

# BROWSER TESTS AND SCREENSHOTS

- Before writing UI or onchange tests, read and follow [odoo-browser-tests](../odoo-browser-tests/SKILL.md) for tour creation, screenshot capture and inspection with `describe_screenshot`.
- Verify saved records after the tour. Report each visible criterion against its inspected PNG. NEVER claim visual success from a passing tour alone.

# EXECUTION

- Development → focused `odoo_test` runs. Review and CI → full suite. Isolate expensive performance tests on populated data.
- Record scenario, expected and actual results per outcome. Conflicting or inconclusive evidence → FAIL. Lint and counts prove no business outcome.

# UPGRADES

- Trace Community update behavior. Run `odoo_migration` prepare, upgrade and check from the shipped revision. NEVER substitute a same-version update.
- Add migrations ONLY for reproduced failures or explicit mandates. Delete only owned records by stable ID. NEVER by label, age or position.
- Seed unrelated namesakes. Compare IDs and values before and after. Repeat cleanup. Verify fresh install separately.
