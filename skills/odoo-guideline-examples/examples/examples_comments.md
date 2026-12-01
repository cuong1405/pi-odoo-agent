# Examples: Comments and messages

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-guidelines/guidelines/comments.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Plain ASCII punctuation in comments and messages

Guideline: [Plain ASCII punctuation in comments and messages](../../odoo-guidelines/guidelines/comments.md#plain-ascii-punctuation-in-comments-and-messages). Rule: ASCII punctuation only in comments, docstrings, user-facing strings and commit messages: no em dash, en dash, curly quotes or the ellipsis character.

**Violation** `addons/crm/models/crm_lead.py:1119`: Em dash in a translatable string. Fix: `'Phew, that took some effort, but you nailed it. Good job!'`.

```python
            return _('Phew, that took some effort — but you nailed it. Good job!')
```

**Violation** `addons/crm/models/crm_lead.py:1181`: Curly apostrophe in a translatable string. Fix: `didn't`.

```python
            return _('Wow, that was fast. That deal didn’t stand a chance!')
```


## Comment a deviation the requirements force

Guideline: [Comment a deviation the requirements force](../../odoo-guidelines/guidelines/comments.md#comment-a-deviation-the-requirements-force). Rule: Name the guideline and the requirement that forces a deviation in a comment next to the code.

**Observed** `addons/mail/models/mail_thread.py:1151-1159`: The comment points to the stable fix that required a context-based duplicate-query workaround and says when to remove it. For a new deviation, also name the guideline it departs from.

```python
    @api.model
    def _detect_write_to_catchall(self, msg_dict):
        """Return True if directly contacts catchall."""
        # Note: tweaked in stable to avoid doing two times same search due to bugfix
        # (see odoo/odoo#161782), to clean when reaching master
        if self.env.context.get("mail_catchall_aliases"):
            catchall_aliases = self.env.context["mail_catchall_aliases"]
        else:
            catchall_aliases = self.env['mail.alias.domain'].search([]).mapped('catchall_email')
```
