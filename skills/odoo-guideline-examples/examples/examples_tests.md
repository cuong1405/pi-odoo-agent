# Examples: Tests

Real Odoo 20.0 code (commit `530bc2789e2`) against `odoo-guidelines/guidelines/tests.md`, which you read whole as well. **Good** follows the rule. **Violation** is upstream code that breaks it: recognise the pattern, never copy it, never extend it. **Observed** is neither clean nor a clear violation. How to read these examples: `../SKILL.md`.


## Tests

Guideline: [Tests](../../odoo-guidelines/guidelines/tests.md#tests). Rule: Tag exactly one of `at_install` / `post_install`; start from `BaseCommon`; build shared records in `setUpClass`; `assertQueryCount` only in dedicated performance tests; `mute_logger` for expected errors; every test file imported from `tests/__init__.py`.

**Good** `addons/crm/tests/test_crm_ui.py:8-9`: `@tagged('post_install', '-at_install')` on an `HttpCase`.

```python
@tagged('post_install', '-at_install')
class TestUi(HttpCase, TestCrmCommon):
```

**Violation** `addons/crm/tests/test_digest.py:12-13`: `at_install` with only a `# LEGACY at_install` comment: the guideline asks for a comment that justifies why the test must run before other modules load.

```python
@tagged('at_install', '-post_install')  # LEGACY at_install
class TestCrmDigest(TestDigestCommon):
```

**Good** `addons/sales_team/tests/common.py:1-20`: A common test class built on `BaseCommon`, with shared records built once in `setUpClass`.

```python
# Part of Odoo. See LICENSE file for full copyright and licensing details.

from odoo.tests import TransactionCase

from odoo.addons.base.tests.common import BaseCommon
from odoo.addons.mail.tests.common import mail_new_test_user


class SalesTeamCommon(BaseCommon):
    _test_user_groups = ('sales_team.group_sale_salesman',)

    _test_user_name = 'Test Sales User'

    @classmethod
    def setUpClass(cls):
        super().setUpClass()

        cls.group_sale_salesman = cls.env.ref('sales_team.group_sale_salesman')
        cls.group_sale_manager = cls.env.ref('sales_team.group_sale_manager')

```

**Good** `addons/mail/tests/test_ir_ui_menu.py:147-152`: The menu performance test warms the cache and measures the query count for the two named users.

```python
    @warmup
    @users('user_portal', 'user_public')
    def test_look_for_existing_menu_root_user_no_access(self):
        Menu = self.env['ir.ui.menu']
        with self.assertQueryCount(user_portal=3, user_public=3):
            self.assertEqual(Menu._get_best_backend_root_menu_id_for_model('res.partner'), None)
```

**Observed** `addons/crm/tests/test_performances.py:57-61`: A dedicated performance test scopes the query budget to a sales user and warms one cache entry. Use the framework's `@warmup` and `@users` for new query-count tests.

```python
        # randomness: at least 1 query, +3 for demo -> 868 + 5
        with self.with_user('user_sales_manager'):
            self.env.user._is_internal()  # warmup the cache to avoid inconsistency between community an enterprise
            with self.assertQueryCount(user_sales_manager=753):
                self.env['crm.team'].browse(self.sales_teams.ids)._action_assign_leads()
```

**Good** `addons/crm/tests/__init__.py:4-21`: The package imports every `test_*.py` module so the runner can discover the classes.

```python
from . import test_crm_activity
from . import test_crm_lead
from . import test_crm_lead_assignment
from . import test_crm_lead_duration_mixin
from . import test_crm_lead_notification
from . import test_crm_lead_convert
from . import test_crm_lead_convert_mass
from . import test_crm_lead_duplicates
from . import test_crm_lead_merge
from . import test_crm_lead_multicompany
from . import test_crm_lead_smart_calendar
from . import test_crm_ui
from . import test_crm_pls
from . import test_crm_rainbowman
from . import test_digest
from . import test_performances
from . import test_res_partner
from . import test_sales_team_ui
```


## Freeze the cursor time with mock_datetime_and_now

Guideline: [Freeze the cursor time with mock_datetime_and_now](../../odoo-guidelines/guidelines/tests.md#freeze-the-cursor-time-with-mock_datetime_and_now). Rule: Use `mock_datetime_and_now` when a test depends on both Python time and the transaction timestamp.

**Good** `addons/crm/tests/test_crm_lead.py:1024-1035`: The rotting test creates leads and flushes their stage timestamps with both clocks fixed to the same date.

```python
        past = datetime(2025, 1, 10, 12, 0, 0)
        last_year = datetime(2024, 1, 20, 12, 0, 0)

        with self.mock_datetime_and_now(past):
            rotten_leads += self.env['crm.lead'].create([
                {
                    'name': 'Opportunity',
                    'type': 'opportunity',
                    'stage_id': self.stage_team1_1.id,
                } for x in range(3)
            ])
            rotten_leads.flush_recordset(['date_last_stage_update'])  # precalculate stage update
```


## Check a JSON-RPC call by its result, never by its status

Guideline: [Check a JSON-RPC call by its result, never by its status](../../odoo-guidelines/guidelines/tests.md#check-a-json-rpc-call-by-its-result-never-by-its-status). Rule: Use `make_jsonrpc_request` and assert on its result or expected exception.

**Good** `addons/mail/tests/test_mail_poll.py:24-37`: The poll test uses the returned ID to verify the created record. An RPC error raises before a result can be asserted.

```python
    def test_only_one_option_allowed_on_single_option_polls(self):
        self.authenticate(self.user_employee.login, self.user_employee.login)
        poll_id = self.make_jsonrpc_request(
            "/mail/poll/create",
            {
                "duration": 1,
                "options": self.POLL_OPTIONS,
                "question": "What is your favorite food?",
                "thread_id": self.test_record.id,
                "thread_model": self.test_record._name,
            },
        )
        poll = self.env["mail.poll"].search([("id", "=", poll_id)])
        self.assertEqual(poll.option_ids.mapped("option_emoji"), ["🍔", "🍕", "🌮"])
```


## Run the postcommit hooks a test depends on

Guideline: [Run the postcommit hooks a test depends on](../../odoo-guidelines/guidelines/tests.md#run-the-postcommit-hooks-a-test-depends-on). Rule: Run relevant hooks through a committing test cursor or flush and run them on the test cursor in registry test mode.

**Observed** `addons/mail/tests/discuss/test_discuss_channel_last_interest.py:180-189`: The test runs the queued hook in registry test mode so the hook's cursor can see the test data. This hook is already queued. For code that queues hooks during precommit, flush and clear the cache before running the queue.

```python
    def test_postcommit_sync_applies_queued_value(self):
        channel = self._make_channel("async-e2e")
        with patch.dict(tools.config._runtime_options, {"test_enable": False}):
            channel._update_last_interest_dt(date=self.dt_late)
        # the scheduled hook opens its own cursor: run it in registry test mode so that cursor
        # shares the test transaction (and thus sees the queued row)
        with self.registry_test_mode():
            self.env.cr.postcommit.run()
        self.assertEqual(channel.last_interest_dt, self.dt_late, "the post-commit hook syncs the queued value onto the channel")
        self.assertFalse(self._pending(channel), "the queue is drained by the post-commit sync")
```


## Clear the cache before acting as a restricted user

Guideline: [Clear the cache before acting as a restricted user](../../odoo-guidelines/guidelines/tests.md#clear-the-cache-before-acting-as-a-restricted-user). Rule: Invalidate cached values before acting as a restricted user or company. Odoo's `assertRaises(AccessError)` already clears the cache before its block.

**Good** `addons/crm/tests/test_crm_lead_multicompany.py:245-251`: The negative-access assertion clears the cache before a sales manager from the other company attempts to read the lead.

```python
        # force company manually
        crm_lead_form.company_id = self.company_2
        lead = crm_lead_form.save()

        # user_sales_manager cannot read it due to MC rules
        with self.assertRaises(AccessError):
            lead.with_user(self.user_sales_manager).read(['name'])
```
