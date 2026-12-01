# Examples: Performance

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-guidelines/guidelines/performance.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Batch ORM calls

Guideline: [Batch ORM calls](../../odoo-guidelines/guidelines/performance.md#batch-orm-calls). Rule: One ORM call for the whole collection; no `search`, `search_count`, `_read_group` or `create` inside a loop over records.

**Good** `addons/crm/models/crm_team.py:77-84`: One grouped `_read_group`, then a dict lookup per record.

```python
    def _compute_lead_unassigned_count(self):
        leads_data = self.env['crm.lead']._read_group([
            ('team_id', 'in', self.ids),
            ('user_id', '=', False),
        ], ['team_id'], ['__count'])
        counts = {team.id: count for team, count in leads_data}
        for team in self:
            team.lead_unassigned_count = counts.get(team.id, 0)
```

**Violation** `addons/crm/wizard/crm_merge_opportunities.py:46-56`: Each wizard can issue two queries. Batch the candidate teams across users and reuse the results for membership and fallback.

```python
    @api.depends('user_id')
    def _compute_team_id(self):
        """ When changing the user, also set a team_id or restrict team id
            to the ones user_id is member of. """
        for wizard in self:
            if wizard.user_id:
                user_in_team = False
                if wizard.team_id:
                    user_in_team = wizard.env['crm.team'].search_count([('id', '=', wizard.team_id.id), '|', ('user_id', '=', wizard.user_id.id), ('member_ids', '=', wizard.user_id.id)])
                if not user_in_team:
                    wizard.team_id = wizard.env['crm.team'].search(['|', ('user_id', '=', wizard.user_id.id), ('member_ids', '=', wizard.user_id.id)], limit=1)                    
```

**Violation** `addons/crm/models/crm_lead.py:1060-1064`: Calling `_stage_find` on the same `self` for each lead repeats the search and offers stages from other teams in the batch. Fetch candidate stages once and group them by team before choosing a stage for each lead.

```python
        # group the leads by team_id, in order to write once by values couple (each write leads to frequency increment)
        leads_by_won_stage = {}
        for lead in self:
            won_stages = self._stage_find(domain=[('is_won', '=', True)], limit=None)
            # ABD : We could have a mixed pipeline, with "won" stages being separated by "standard"
```


## Use search_fetch when the domain and the rules are simple

Guideline: [Use search_fetch when the domain and the rules are simple](../../odoo-guidelines/guidelines/performance.md#use-search_fetch-when-the-domain-and-the-rules-are-simple). Rule: Use `search_fetch(domain, fields)` for known fields when the domain and access rules are simple.

**Good** `odoo/addons/base/models/res_partner.py:622-626`: One query selects companies by `partner_id` and fetches the field that the following loop reads.

```python
        partners = self.filtered(lambda p: p.is_company and p.company_id)
        companies = self.env['res.company'].search_fetch([('partner_id', 'in', partners.ids)], ['partner_id'])
        for company in companies:
            if company != company.partner_id.company_id:
                raise ValidationError(_('The company assigned to this partner does not match the company this partner represents.'))
```

**Observed** `addons/crm/models/res_partner.py:16-21`: Prefetches `parent_id` when fetching candidate contacts for the hierarchy walk. Check the plan with the actual partner rules before applying this pattern to a complex hierarchy or domain.

```python
    def _fetch_children_partners_for_hierarchy(self):
        # retrieve all children partners and prefetch 'parent_id' on them, saving
        # queries for recursive parent_id browse
        return self.with_context(active_test=False).search_fetch(
            [('id', 'child_of', self.ids)], ['parent_id'],
        )
```


## Do not read an x2many that grows without bound

Guideline: [Do not read an x2many that grows without bound](../../odoo-guidelines/guidelines/performance.md#do-not-read-an-x2many-that-grows-without-bound). Rule: Do not read messages, followers, members or logs to count or test them; ask the comodel with `search_count(..., limit=...)`.

**Violation** `addons/crm/models/crm_lead.py:1117-1119`: This threshold loads every message ID. Use `search_count(..., limit=25)` on `mail.message` with the lead's model and ID and the field domain excluding `user_notification`. Match the field's `bypass_search_access` for this count.

```python
        # checked here as it is its position in the priority order
        if len(self.message_ids) >= 25:
            return _('Phew, that took some effort — but you nailed it. Good job!')
```


## Performance conventions

Guideline: [Performance conventions](../../odoo-guidelines/guidelines/performance.md#performance-conventions). Rule: Apply domain predicates in the query where possible and index repeated lookups with a set or dictionary.

**Good** `addons/crm/models/res_partner.py:30-39`: A set of contact IDs makes repeated membership checks cheap while walking the parent hierarchy.

```python
        opportunity_data = self.env['crm.lead'].with_context(active_test=False)._read_group(
            domain=self._get_contact_opportunities_domain(),
            groupby=['partner_id'], aggregates=['__count']
        )
        current_pids = set(self._ids)
        for partner, count in opportunity_data:
            while partner:
                if partner.id in current_pids:
                    partner.opportunity_count += count
                partner = partner.parent_id
```

**Violation** `addons/crm/models/crm_team.py:134-145`: Each scoring frequency scans the candidate rows again. Index the existing rows by `(variable, value)` and update the lookup as rows are created or merged.

```python
        frequencies = self.env['crm.lead.scoring.frequency'].search([('team_id', 'in', self.ids)])
        if frequencies:
            existing_noteam = self.env['crm.lead.scoring.frequency'].sudo().search([
                ('team_id', '=', False),
                ('variable', 'in', frequencies.mapped('variable'))
            ])
            for frequency in frequencies:
                # skip void-like values
                if float_compare(frequency.won_count, 0.1, 2) != 1 and float_compare(frequency.lost_count, 0.1, 2) != 1:
                    continue

                match = existing_noteam.filtered(lambda frequ_nt: frequ_nt.variable == frequency.variable and frequ_nt.value == frequency.value)
```
