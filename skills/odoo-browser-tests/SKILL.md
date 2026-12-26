---
name: odoo-browser-tests
description: Run UI tours and verify screenshots.
---

1. Use HttpCase. Create the actor and register the tour. Assert the required visible result before ending the tour.
2. Use odoo_test with addons, selector and mode only. Capture only the target tour after its wait succeeds, before cleanup. Never force failure.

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

3. Use the exact PNG path logged for that method. Send one image to Gemini Auto via describe_screenshot. Include actor, action and visible criteria in question.
4. Check visible facts. Investigate NO. Missing image, UNCLEAR or error means unverified. Always keep browser assertions independent.
