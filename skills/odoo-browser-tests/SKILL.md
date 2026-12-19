---
name: odoo-browser-tests
description: Select and verify critical Odoo user journeys during final review.
---

# Verify the user journey

Choose critical journeys that cross the browser and server. Extend the closest
existing tour. Use HOOT for isolated JavaScript or Owl behavior and Python for
backend variations. Run browser tests at final review unless a UI defect
requires earlier diagnosis.

1. Start as the intended user with identifiable test records. Name each
   significant step by its action and expected visible change.
2. Use bounded waits for observable transitions. Check the active view and
   target record before acting. Assert the actual notification or changed
   value, including failures that change what the user should do next.
3. Reload when persistence matters. Check the saved result independently
   of the notification.

On failure, make the first broken step identifiable. Include the expected
target and the relevant observed state, such as the active view, selected
record, visible warning or failed RPC. Use built-in diagnostics first.
Avoid full page dumps, fixed sleeps and longer timeouts that hide a wrong step.

```text
Select Visual Lead before batch send. Expected CRM list with Visual Lead.
Observed lead form, no list rows. Last successful step opened the lead form.
```

Use screenshots for optional visual judgment. If inspection fails, report
what remains unverified and rely on browser assertions for behavior.
