---
name: odoo-browser-tests
description: Run UI tours and verify screenshots.
---

## Write the tour

1. Use HttpCase. Create the actor and register the tour. Assert the required visible result before ending the tour.
2. Capture the target tour after its wait succeeds, before cleanup. NEVER force failure.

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

## End-to-end review

In managed tasks, run the tour at review-gate after saving initial verdicts.
Use the intended actor and inspect the screenshot for each required UI outcome.

3. Use the exact PNG path logged for that method. Call describe_screenshot once per image. Include actor, action and visible criteria in question.
4. Report each visible criterion against its inspected PNG. Investigate NO. Missing image, UNCLEAR or error means unverified. NEVER infer visual success from a passing tour.
5. Verify saved records after the tour. Keep browser assertions independent.
