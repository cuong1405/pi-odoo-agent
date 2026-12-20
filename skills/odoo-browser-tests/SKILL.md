---
name: odoo-browser-tests
description: Select and verify critical Odoo user journeys during final review.
---

# Verify the user journey

- Extend existing tours for critical browser-to-server flows.
  Use HOOT for isolated JS or Owl behavior. Use Python for backend variations.
- Run browser tests at final review. Run earlier for UI diagnosis.
- Use the intended user and identifiable records. Name each action and visible outcome.
- Check the view and record. Wait for observable changes with bounded timeouts.
  Assert results and actionable errors. Reload to verify persistence.
- Report the first failing step, expected target and observed state.
  Include relevant warnings or failed RPCs. Use built-in diagnostics first.
  Skip page dumps, fixed sleeps and blind timeout increases.
- Screenshots are optional. Report unverified visuals if inspection fails.
  Verify behavior through browser assertions.
