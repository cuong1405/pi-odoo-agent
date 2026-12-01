# Examples: Web: JavaScript

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-web-guidelines/guidelines/javascript.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Organize files by feature, not by type

Guideline: [Organize files by feature, not by type](../../odoo-web-guidelines/guidelines/javascript.md#organize-files-by-feature-not-by-type). Rule: One folder per feature holding its component, template and styles.

**Layout** `addons/crm/static/src/components/team_switcher/`: `team_switcher/` holds the component and its template together.

```
team_switcher.js
team_switcher.xml
```


## End a sort comparator on a unique key

Guideline: [End a sort comparator on a unique key](../../odoo-web-guidelines/guidelines/javascript.md#end-a-sort-comparator-on-a-unique-key). Rule: A comparator that can see equal values ends on a unique key, usually `id`.

**Good** `addons/mail/static/src/core/web/activity_list_popover.js:38`: Comparator ends with `|| a.id - b.id`.

```js
            .sort((a, b) => compareDatetime(a.date_deadline, b.date_deadline) || a.id - b.id);
```

**Observed** `addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js:178-180`: The built-in sequences are distinct. If an extension introduces a tie, JavaScript preserves input order within it. Use the template's `moduleXmlId` key as a tiebreaker for lists that allow duplicate sequences.

```js
    get sortedDropdownContentElements() {
        return this.state.dropdownContentElements.toSorted((a, b) => a.sequence - b.sequence)
    }
```


## Batch RPCs

Guideline: [Batch RPCs](../../odoo-web-guidelines/guidelines/javascript.md#batch-rpcs). Rule: Send one request for a collection and combine dependent server operations when they can execute together.

**Good** `addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js:133-145`: One `searchRead` fetches metadata for all module names. The loop consumes the returned records.

```js
                const moduleNames = this.state.dropdownContentElements.map(
                    ({ moduleName }) => moduleName
                );
                this.modulesInfo = {};
                for (const record of await this.orm
                    .cache()
                    .searchRead(
                        "ir.module.module",
                        [["name", "in", moduleNames]],
                        ["id", "name", "shortdesc"]
                    )) {
                    this.modulesInfo[record.name] = { id: record.id, name: record.shortdesc };
                }
```

**Violation** `addons/crm/static/src/views/crm_form/crm_pls_tooltip_button.js:44-57`: The tooltip RPC recomputes and writes probability, then a separate reload fetches it. Return the updated form data with the tooltip payload where the client can apply it safely. Keep the initial save when pending form edits affect the computation.

```js
            // Apply pending changes. They may change probability
            await this.props.record.save();
            if (status(this) === "destroyed" || !this.props.record.resId) {
                return;
            }

            // This recomputes probability, and returns all tooltip data
            const tooltipData = await this.orm.call(
                "crm.lead",
                "prepare_pls_tooltip_data",
                [this.props.record.resId]
            );
            // Update the form
            await this.props.record.load();
```


## Avoid getters

Guideline: [Avoid getters](../../odoo-web-guidelines/guidelines/javascript.md#avoid-getters). Rule: Write a plain function (or an Owl `computed`) instead of a getter.

**Good** `addons/crm/static/src/views/crm_search_model.js:8-10`: The selected team is derived with `computed` from the reactive team list and selected ID.

```js
export class CrmSearchModel extends SearchModel {

    switcherTeam = computed(() => this.state.switcherTeams.find((t) => t.id === this.state.switcherTeamId));
```

**Violation** `addons/crm/static/src/components/team_switcher/team_switcher.js:25-43`: The getters hide computations behind property reads. Use a method for an explicit operation or `computed` for derived reactive state.

```js
    get allTeamsLabel() {
        return _t("All Teams");
    }

    get currentLabel() {
        return this.teams.find((t) => t.id === this.selectedTeamId)?.name || this.allTeamsLabel;
    }

    get hasDropdown() {
        return this.teams.length > 0;
    }

    get selectedTeamId() {
        return this.env.searchModel.state.switcherTeamId;
    }

    get teams() {
        return this.env.searchModel.state.switcherTeams;
    }
```


## Avoid patching JavaScript code

Guideline: [Avoid patching JavaScript code](../../odoo-web-guidelines/guidelines/javascript.md#avoid-patching-javascript-code). Rule: `patch` is strongly discouraged inside Odoo; design an extension point instead.

**Violation** `addons/crm/static/src/activity_menu_patch.js:1-6`: `patch(ActivityMenu.prototype, ...)` in core code.

```js
import { Domain } from "@web/core/domain";
import { ActivityMenu } from "@mail/core/web/activity_menu";
import { patch } from "@web/core/utils/patch";

patch(ActivityMenu.prototype, {
    availableViews(group) {
```


## Use `window` members directly, not the `browser` object

Guideline: [Use `window` members directly, not the `browser` object](../../odoo-web-guidelines/guidelines/javascript.md#use-window-members-directly-not-the-browser-object). Rule: Write `localStorage`, `setTimeout`... without the `browser.` prefix; only `location` is imported from `@web/core/browser/browser`.

**Violation** `addons/crm/static/src/views/crm_search_model.js:153`: `browser.localStorage.getItem(...)`. Fix: `localStorage.getItem(...)`, and drop the import.

```js
        let teamId = JSON.parse(browser.localStorage.getItem("crm.switcher_team_id"));
```

**Violation** `addons/crm/static/src/views/crm_search_model.js:1`: Remove the deprecated import once the remaining `browser.localStorage` calls use `localStorage` directly.

```js
import { browser } from "@web/core/browser/browser";
```


## Use the Owl 3 hooks, not the Owl 2 compatibility ones

Guideline: [Use the Owl 3 hooks, not the Owl 2 compatibility ones](../../odoo-web-guidelines/guidelines/javascript.md#use-the-owl-3-hooks-not-the-owl-2-compatibility-ones). Rule: Use `useOnChange` for selected reactive dependencies and a signal reference for DOM access.

**Good** `addons/web/static/src/core/user_switch/user_switch.js:10-24`: The callback focuses a button when the root element becomes available. The dependency function tracks the signal reference, and optional chaining handles its initial null value.

```js
    rootRef = signal.ref();

    setup() {
        const users = getLastConnectedUsers();
        this.state = proxy({
            users,
            displayUserChoice: users.length > 1,
        });
        this.form = document.querySelector("form.oe_login_form");
        this.form.classList.toggle("d-none", users.length > 1);
        this.form.querySelector(":placeholder-shown")?.focus();
        useOnChange(
            () => [this.rootRef()],
            (el) => el?.querySelector("button.list-group-item-action")?.focus()
        );
```


## Order concurrent calls with the concurrency helpers

Guideline: [Order concurrent calls with the concurrency helpers](../../odoo-web-guidelines/guidelines/javascript.md#order-concurrent-calls-with-the-concurrency-helpers). Rule: Use `KeepLast` when only the latest response matters and `Mutex` when each operation must run in order.

**Good** `addons/web/static/src/views/graph/graph_model.js:133-137`: `KeepLast` lets only the current graph request update data points and metadata.

```js
    async _fetchDataPoints(metaData) {
        [this.dataPoints] = await this.keepLast.add(this._loadDataPoints(metaData));
        this.metaData = metaData;
        this._prepareData();
    }
```

**Violation** `addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js:120-130`: The opened flag is set before async initialization finishes. A second click can open the dropdown without module metadata, and a rejected first load leaves initialization marked as complete. Guard initialization with a shared in-flight promise and allow retries after failures.

```js
    async toggleDropdown() {
        for (const dropdownContentElement in this.state.dropdownContentElements) {
            this.resetDescription(this.state.dropdownContentElements[dropdownContentElement]);
        }
        if (this.dropdownWasAlreadyOpened) {
            this.dropdown.isOpen = !this.dropdown.isOpen;
            return;
        }
        this.dropdownWasAlreadyOpened = true;

        const proms = [];
```


## JavaScript formatting

Guideline: [JavaScript formatting](../../odoo-web-guidelines/guidelines/javascript.md#javascript-formatting). Rule: Use the Odoo ESLint configuration for four spaces, double quotes, semicolons and 100 columns.

**Good** `addons/crm/static/src/views/check_rainbowman_message.js:1-9`: A short helper follows the configured indentation, quotes and statement terminators.

```js
export async function checkRainbowmanMessage(orm, effect, recordId) {
    const message = await orm.call("crm.lead", "get_rainbowman_message", [[recordId]]);
    if (message) {
        effect.add({
            message,
            type: "rainbow_man",
        });
    }
}
```

**Violation** `addons/crm/static/src/views/crm_form/crm_pls_tooltip_button.js:30-36`: The popover options mix single and double quotes and omit the trailing comma. Follow the formatter on touched lines and preserve the stable branch's surrounding style.

```js
        this.orm = useService("orm");
        this.ui = useService("ui");
        this.popover = usePopover(CrmPlsTooltip, {
            popoverClass: 'mt-2 me-2',
            position: "bottom-start",
            useBottomSheet: this.ui.isSmall
        });
```
