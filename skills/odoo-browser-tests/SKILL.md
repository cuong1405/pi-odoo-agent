---
name: odoo-browser-tests
description: >-
  Use for every Odoo UI requirement. Reproduce the user's workflow in a
  browser and assert the expected result. Screenshot inspection is optional.
---

# Verify browser behavior

For each UI requirement, exercise the workflow as the intended user and
assert the observable outcome. Record the test name, action, expected result
and observed result in the review evidence.

1. Prepare representative records, permissions and company context. Mock
   external services where applicable.
2. Use an Odoo browser tour or browser test to navigate, enter values, click
   controls and submit as the user would. Wait for specific rendered states
   with bounded timeouts. Avoid fixed sleeps.
3. Check the actual result, such as the selected record, field value, dialog,
   notification or visible controls. For saved changes, reopen the record
   and verify persistence. For denied actions, confirm the expected refusal
   and unchanged data. For layout requirements, assert the relevant rendered
   properties, such as element visibility, order or overlap.
4. Confirm the relevant checks executed on the final revision. A skipped
   test, a page load or a captured image alone cannot establish behavior.
   If existing coverage only opens the screen, add the missing interaction
   and assertion.

For example, select two leads, submit a batch with mocked success and
timeout responses and assert the notification reports one accepted and
one unknown outcome. Reopen each lead and check that only the accepted
message appears as sent.

## Running checks

Use the mounted tools and confirm the test APIs in the checkout. Stop any
session-owned `odoo_server` before testing. Run focused checks while working.
For combined verification use all contract addons in order and their shared
populated database. The suite runs ordinary browser tests and selects
`Test...Visual` classes separately. Use `visual: true` to require such a class.
Keep browser `HttpCase` tests tagged `post_install` and `-at_install`.

Browser checks need `websocket-client` and Chrome or Chromium visible in
the sandbox. Check `ODOO_BROWSER_BIN`, PATH and the Chromium snap mount.
For missing dependencies report `bash tools/setup_odoo.sh` from the Pi setup
repository on the host. Check sandbox mounts separately.

## Optional screenshots

Use screenshots when they help explain a failure or check a visual detail.
Ask `describe_screenshot` a specific question about a relevant image and
investigate any discrepancy with browser assertions. Never claim to have
inspected an unavailable image.

If vision is unavailable, continue with the browser evidence. Do not rerun
verification solely to produce or inspect images. If an expected outcome
still lacks evidence, add a focused browser assertion for that outcome.
