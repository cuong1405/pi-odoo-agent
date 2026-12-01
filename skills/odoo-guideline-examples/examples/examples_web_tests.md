# Examples: Web: tests

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-web-guidelines/guidelines/tests.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Pair every absence check with a positive one

Guideline: [Pair every absence check with a positive one](../../odoo-web-guidelines/guidelines/tests.md#pair-every-absence-check-with-a-positive-one). Rule: Prove the relevant UI state before checking for absence. If the element should never appear, wait one more animation frame after the positive evidence.

**Good** `addons/crm/static/tests/crm_team_switcher.test.js:239-247`: The team switcher is visible on Pipeline. After navigating to Leads, the test confirms the new breadcrumb before checking that the switcher is gone.

```js
    await getService("action").doAction(1);
    // Previous breadcrumbs should be kept, with the team switcher displayed after them
    expect(".o_control_panel .breadcrumb-item").toHaveText("Leads");
    expect(".o_last_breadcrumb_item").toHaveText("Pipeline");
    expect(".o_cp_team_switcher:contains('All Teams')").toHaveCount(1);
    // Previous breadcrumbs should still allow going back
    await contains(".o_control_panel .breadcrumb-item a").click();
    expect(".o_last_breadcrumb_item").toHaveText("Leads");
    expect(".o_cp_team_switcher").toHaveCount(0);
```

**Violation** `addons/crm/static/tests/crm_rainbowman.test.js:362-365`: The absence assertion runs before the mock-step assertion. First verify the save changed the UI to the expected stage, wait a frame for effects, then assert that no reward was rendered.

```js
    await contains(".o_statusbar_status button[data-value='2']").click();
    await contains("button.o_form_button_save").click();
    expect(".o_reward svg.o_reward_rainbow_man").toHaveCount(0);
    expect.verifySteps(["no rainbowman"]);
```


## Freeze the time when a test meets a timer

Guideline: [Freeze the time when a test meets a timer](../../odoo-web-guidelines/guidelines/tests.md#freeze-the-time-when-a-test-meets-a-timer). Rule: A Hoot test that triggers a debounced or delayed call calls `freezeTime()` then `advanceTime`.

**Good** `addons/mail/static/tests/discuss/call/call_surface_stability.test.js:645-658`: The test freezes the clock before Alice stops talking and advances to one millisecond before the timer expires. The roster is still unchanged at that boundary.

```js
    // Frozen, `requestAnimationFrame` stops firing too, hence the `advanceFrame` calls.
    freezeTime();

    // Alice going quiet does not free her place until her SPEAKER_WINDOW has lapsed.
    getService("discuss.rtc").updateSessionInfo({
        [remotes.Alice.sessionId]: { isTalking: false },
    });
    await advanceFrame(1);
    await advanceTime(SPEAKER_WINDOW - 1);
    expect(
        queryAll(".o-discuss-Call-mainCards .o-discuss-CallParticipantCard").map((el) =>
            el.getAttribute("aria-label")
        )
    ).toEqual(["Alice", "Bob", "Charlie", "Dave"]);
```
