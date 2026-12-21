---
name: odoo-browser-tests
description: Select and verify critical Odoo user journeys end to end.
---

# Verify the user journey

- Extend existing tours for critical browser-to-server flows.
  Use HOOT for isolated JS or Owl behavior. Use Python for backend variations.
- During implementation, run browser tests only for UI diagnosis.
- Use the intended user and identifiable records. Name each action and visible outcome.
- Check the view and record. Wait for observable changes with bounded timeouts.
  Assert results and actionable errors. Reload to verify persistence.
- Report the first failing step, expected target and observed state.
  Include relevant warnings or failed RPCs. Use built-in diagnostics first.
  Skip page dumps, fixed sleeps and blind timeout increases.

## Visual checks

- Always assert behavior. Never force failures to capture evidence.
- Screenshots only for visual judgments. Use an absolute output path.
- End the `Test...Visual` HttpCase tour at the target state.
  Wrap `ChromeBrowser._wait_code_ok` for this test only. Call the original first.
  On success, call `browser.take_screenshot().result(timeout=10)` before cleanup.
- Check the PNG with `describe_screenshot`. If inspection fails, report the
  visual criterion as unverified.
