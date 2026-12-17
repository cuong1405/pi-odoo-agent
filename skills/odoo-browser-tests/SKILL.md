---
name: odoo-browser-tests
description: >-
  Browser tests and screenshot verification for Odoo UI requirements: capture a screenshot
  with ChromeBrowser, inspect it with describe_screenshot, and record the evidence. Use when
  a task has any UI requirement (a view, list, form, kanban, dialog, report layout).
---

# Browser tests: always capture, always inspect

A green browser test only says the page loaded. The screenshot is the verification, so a UI
requirement is verified only when `describe_screenshot` has inspected the image and *you*
have judged its report against the requirement.

## Setup

Browser checks need `websocket-client` and an executable Chrome or Chromium
visible inside the sandbox. Odoo honors `ODOO_BROWSER_BIN` and searches PATH.
The runner uses `/snap/chromium/current/usr/lib/chromium-browser/chrome` as
a fallback when native discovery finds no browser. For missing dependencies report
`bash tools/setup_odoo.sh` from the Pi setup repository on the host. Check
the sandbox mounts separately. A skipped browser test supplies no evidence.

Use `odoo_test` with `selector: "Test<Module>Visual.test_<page>_screenshot"`
to reproduce a failure. Pass a directory in `screencasts` for browser recordings or
`debug: ["odoo.http"]` for HTTP logs. Use `selector: "hoot"` for JS assertions.
Stop any session-owned `odoo_server` before tests and final verification.

For UI work use `odoo_test` with `mode: "suite"` and `visual: true` to require screenshots.
After the gate requests review and you finish `odoo-review` fixes, pass
`visual: true` to `odoo_verify` with all contract `addons` in order
and the shared populated database. Name the class `Test<Module>Visual` so the runner selects
it separately from the normal suite. Keep the `HttpCase` class `post_install`.

## Capture

Odoo only saves screenshots on failure; to capture on pass, build the `ChromeBrowser`
yourself instead of `start_tour` / `browser_js`:

```python
from odoo.tests.common import HttpCase, ChromeBrowser
from odoo.tests import tagged

@tagged('post_install', '-at_install')
class Test<Module>Visual(HttpCase):
    browser_size = "1440,2400"   # set before the browser is built

    def test_<page>_screenshot(self):
        browser = ChromeBrowser(self, headless=True)
        self.addCleanup(browser.stop)          # a bare browser.cleanup leaks the process
        with self.allow_requests(browser=browser):
            self.authenticate("admin", "admin", browser=browser)
            url = f"{self.base_url()}/web?db={self.env.cr.dbname}#action=<module>.<action_xmlid>"
            browser.navigate_to(url, wait_stop=True)

            # Wait for rendered content, never a fixed sleep or readyState.
            browser._websocket_request("Runtime.evaluate", params={
                "expression": """
                    new Promise(resolve => {
                        const check = () => {
                            if (document.querySelector('.o_list_view, .o_kanban_view, .o_form_view')
                                && !document.querySelector('.o_loading_indicator')) {
                                resolve(true);
                            } else {
                                requestAnimationFrame(check);
                            }
                        };
                        requestAnimationFrame(check);
                    });
                """,
                "awaitPromise": True,
            }, timeout=30)

            browser.take_screenshot("<page>_")   # prefix must match \w*_
```

Never hardcode host, port or DB in the URL. The `/web?db=...#action=` form is the one that
honours the hash. Capture the states that matter (populated, empty, an error or warning
state, the relevant form, list or kanban). Use the PNG paths returned by
`odoo_test` or `odoo_verify`. Odoo's default is `/tmp/odoo_tests/<db>/screenshots/`.
Keep the original paths and inspect the fresh verification images during review.

## Inspect

Inspect **every** generated PNG with the `describe_screenshot` tool, one call per image
(never open screenshots with `read`).

- `path`: the PNG. `question`: the requirement stated checkably, for example "Is this the
  Sales Orders list with columns Number, Customer, Total, 3 rows, Total = 120.00 each, and no
  error banner?". A vague question gives a vague answer.
- Read the whole report: **Observations**, **Problems seen**, **Answer** (YES/NO/UNCLEAR).
  `NO`, `UNCLEAR`, or any entry under Problems seen means the requirement is not verified:
  fix and re-capture, re-ask with a sharper question, or capture the missing state.
- The report is a model's reading and can be wrong. If it contradicts the test or the code,
  re-ask with a narrower question rather than trusting either blindly. Never edit a report.
- Confirm the expected view rendered: not blank, not a "Bad Request" or error page, correct
  view and data. A file existing proves nothing.
- The tool saves each report as `<png>.vision.md` next to the image. Put that path and the
  one-sentence Answer in the matching `review.results` entry's `evidence`. If the tool fails for every model it
  says so: report a blocker, and do not describe a screenshot from imagination or from the
  test output.
- If the image contradicts the requirement, fix the code and re-capture.
