---
name: odoo-verification
description: Diagnose Odoo 20 failures. Verify business outcomes, access, browser behavior and upgrades.
---

# FAILURE → STOP EDITING

Follow AGENTS.md SOURCE AND DEBUGGING in order. A logged failure counts as reproduction.

# ASSERTIONS MUST DIRECT INVESTIGATION

- EVERY supported assertion → `msg=`. Otherwise wrap in `self.subTest(msg=...)`.
- State scenario, violated rule and investigation target. Name the model, method, field or route to trace. Add expected and actual values missing from native output.
- NEVER repeat the assertion, guess the cause, prescribe a fix or print secrets and private data.
- Example → `msg="Anonymous recipient with a valid link must receive the VCF. Trace /vcard dispatch and employee selection."`

# PROVE THE TEST WORKS

- Regression → prove failure before fixing. Missing baseline evidence during review → use an isolated baseline after saving initial verdicts.
- Derive literal expectations from approved requirements. NEVER copy production calculations. Use `assertRecordValues` and `with self.assertRaises(ExpectedError, msg=...)`.
- Follow links to the final response. External formats → read the spec, inspect raw output and import independently.
- Set `_test_user_groups` to a tuple of minimum group XML IDs. Justify each extra group. NEVER set it to `None`.
- Privileged fixture → `Model.sudo().create(vals).with_env(self.env)`. Exercise as the user.
- Concurrency → overlap transactions.

# BROWSER TESTS AND SCREENSHOTS

Follow [odoo-browser-tests](../odoo-browser-tests/SKILL.md) for tours and visual evidence.

# EXECUTION

- Isolate expensive performance tests on populated data.
- Record scenario, expected and actual results per outcome. Conflicting or inconclusive evidence → FAIL. Lint and counts prove no business outcome.

# UPGRADES

- For missing upgrade evidence, use `odoo_migration` prepare, upgrade and check from the shipped revision. NEVER substitute a same-version update.
- Add migrations ONLY for reproduced failures or explicit mandates. Delete only owned records by stable ID. NEVER by label, age or position.
- Seed unrelated namesakes. Compare IDs and values before and after. Repeat cleanup. Verify fresh install separately.
