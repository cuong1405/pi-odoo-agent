---
name: odoo-browser-tests
description: Capture a successful Odoo tour at a specific business outcome and inspect the screenshot.
---

# Capture the business outcome

Choose the actor, action and visible result. End the tour when that result is
visible. For example, have a buyer submit a 90,000 offer and wait for the
property name, amount and confirmation to appear together.

Use a `Test...Visual` HttpCase. Scope the capture to that tour. Call the original
wait first so a failed tour stays failed. Request the screenshot before browser
cleanup. Never induce an error to get a screenshot.

```python
from unittest.mock import patch

from odoo.tests.common import ChromeBrowser, HttpCase


class TestOfferVisual(HttpCase):
    def test_buyer_sees_offer_confirmation(self):
        wait = ChromeBrowser._wait_code_ok

        def capture(browser, *args, **kwargs):
            result = wait(browser, *args, **kwargs)
            browser.take_screenshot(prefix="offer_confirmed_").result(timeout=10)
            return result

        with patch.object(ChromeBrowser, "_wait_code_ok", capture):
            self.start_tour("/estate", "buyer_confirms_offer", login=self.buyer.login)
```

Supply the scenario's buyer fixture and registered tour. Give `odoo_test` an
absolute `screenshots` directory. Use the exact PNG path reported for that method.

# Inspect the screenshot

Call `describe_screenshot` once per image. Include the scenario and visible
acceptance criteria in `question`.

```json
{
  "path": "<absolute PNG path from Screenshot in>",
  "question": "After the buyer submits an offer, does the confirmation show Garden House and 90,000 together, with neither value clipped or obscured?"
}
```

Check the visible facts against the requested outcome. Investigate NO.
Mark missing images, UNCLEAR or inspection errors as visually unverified.
Keep browser assertions independent of the visual verdict.
