---
name: odoo-browser-tests
description: >-
  For each UI requirement, decide which user journeys need end-to-end coverage.
---

# Choose UI coverage

Check existing Odoo and addon tests first. Reuse coverage for standard
framework behavior. Extend the closest test when the addon changes the outcome.
Follow the applicable testing sections in `odoo-guidelines` and
`odoo-web-guidelines` for implementation.

- Cover backend variations in Python and isolated JavaScript or Owl behavior
  in HOOT. Avoid repeating equivalent cases in tours.
- Prioritize tours for important workflows that cross the browser and server.
  Reproduce the user's actions and confirm the visible result and any saved
  changes. Include failures that change what the user sees or must do next.
  One journey can cover several requirements.
- Run focused checks while developing. Include the relevant journeys in final
  verification. A page load alone cannot confirm a workflow.

Use optional screenshot inspection for visual judgment or diagnosis.
If vision is unavailable, report any unverified visual detail and continue
with the browser evidence. Do not rerun a suite just to inspect images.
