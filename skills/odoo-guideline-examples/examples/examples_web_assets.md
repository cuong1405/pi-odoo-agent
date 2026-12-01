# Examples: Web: assets

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-web-guidelines/guidelines/assets.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Assets

Guideline: [Assets](../../odoo-web-guidelines/guidelines/assets.md#assets). Rule: Ship page resources with the addon. Put readable third-party libraries under `static/lib/`.

**Good** `addons/crm/static/src/components/lead_generation_dropdown/lead_generation_dropdown.js:38-43`: The lead-sourcing icon is served from the CRM addon. Its image is tracked in the same revision.

```js
                    description: _t("Search in our directory of 580M+ entities"),
                    hasAccess: user.isAdmin,
                    icon: "/crm/static/src/img/lead_sourcing.png",
                    sequence: 10,
                    moduleName: "crm_iap_mine",
                    moduleXmlId: "base.module_crm_iap_mine",
```

**Violation** `addons/crm/static/src/components/promote_mail_plugins_dialog/promote_mail_plugins_dialog.xml:29-39`: The Gmail and Outlook button images depend on a CDN. Ship the icons with the addon and keep the marketplace URLs as navigation links.

```xml
                        <a title="Gmail" role="button" class="btn btn-secondary"
                            href="https://workspace.google.com/marketplace/app/odoo_inbox_addin/546131068990"
                            target="_blank">
                            <img src="https://download.odoocdn.com/digests/mail_plugin/static/src/img/gmail.png" style="width: 20px; margin-right: 5px;"/>
                            Get it for Gmail
                        </a>
                        <a title="Outlook" role="button" class="btn btn-secondary"
                            href="https://marketplace.microsoft.com/en-us/product/WA200009923"
                            target="_blank">
                            <img src="https://download.odoocdn.com/digests/mail_plugin/static/src/img/outlook.png" style="width: 20px; margin-right: 5px;"/>
                            Get it for Outlook
```
