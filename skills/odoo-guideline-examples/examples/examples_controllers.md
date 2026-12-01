# Examples: Controllers

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-guidelines/guidelines/controllers.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Controllers

Guideline: [Controllers](../../odoo-guidelines/guidelines/controllers.md#controllers). Rule: Choose `auth` for the operation and re-decorate route overrides with `@route`.

**Good** `addons/mail/controllers/home.py:8-13`: An empty `@http.route()` on the override inherits the parent route settings.

```python
class Home(WebHome):

    @http.route()
    @add_guest_to_context
    def web_client(self, s_action=None, **kw):
        return super().web_client(s_action, **kw)
```

**Violation** `addons/crm/controllers/main.py:13-22`: The signed email link changes CRM state on GET, against the route rule in `odoo-security`. Have GET render a confirmation and submit the write through an authenticated POST with normal CSRF protection. Preserve the signed-link and record authorization checks.

```python
    @http.route('/lead/case_mark_won', type='http', auth='user', methods=['GET'])
    def crm_lead_case_mark_won(self, res_id, token):
        comparison, record, redirect = MailController._check_token_and_record_or_redirect('crm.lead', int(res_id), token)
        if comparison and record:
            try:
                record.action_set_won_rainbowman()
            except Exception:
                _logger.exception("Could not mark crm.lead as won")
                return MailController._redirect_to_generic_fallback('crm.lead', res_id)
        return redirect
```
