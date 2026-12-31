# Odoo 20.0

## MANAGED TASKS

- Prefer native Odoo behavior and minimal code. Keep only what the contract, verified dependencies, security, data integrity or upgrade compatibility require. Leave out-of-scope behavior untouched.
- Judge tests by distinct acceptance behaviors, never line or branch coverage.

## SOURCE AND DEBUGGING

- After compaction, recheck the contract, assignment, handoff, Git, source and logs.
- Check Community first. Search `/home/ubuntu/src/odoo/community/odoo/` and `/home/ubuntu/src/odoo/community/addons/`. Trace definitions, callers and overrides across ALL configured addon roots. Cite absolute file paths and symbols.
- NEVER invent APIs, historical IDs, migration states or fixtures. Verify against source, Git history and runtime evidence.
- Evidence survives reloads. Only changes to tested behavior, assertions, fixtures or relevant environment invalidate it.
- Verify upgrades ONLY when upgrade behavior changed or required upgrade evidence is missing.

### FAILURE → STOP EDITING. DO THESE STEPS IN ORDER.

1. Read the FULL log, traceback, failing test, helpers and fixtures. Record the failing check, role, company, input, expected result and actual result. Redact sensitive values.
2. Trace EXPECTED back to the acceptance check and fixture. Trace ACTUAL from the real entry point through Odoo, overrides and each super() call. Compare type, meaning and value at each boundary. NEVER infer meaning from a field name.
3. Locate the FIRST divergence. State one possible cause and one observation that would disprove it. Check existing evidence first. Run the smallest probe below if evidence is missing.
4. Record the cause, absolute source path, symbol and observed result. Classify it as code, test, fixture or environment. No proof → NO FIX. NEVER derive expected values from the output under test.
5. Implementation only → fix ONE proven cause. Remove temporary diagnostics. Hand off the fix.

**Choose the probe by failure.**

- ORM or access → `odoo_shell` as the failing user. Check database, company, context, groups, record IDs, loaded overrides, method resolution and computed values. NEVER elevate the user to pass.
- Browser → inspect the failed step, screenshot and console. Trace DOM values to the renderer and model. Compare selected fixtures with the request and response. Client `record.id` and database `record.resId` differ. NEVER change selectors or timeouts without proof.
- Upgrade → check database and before/after versions in logs. Use `odoo_migration` to compare seeded records, XML IDs, bindings and permissions. Separate addon records from unrelated records.
- Lint or tool error → check the exact rule, configuration, command arguments and target. Run the narrowest matching check. Zero tests executed → fix the selector.

**Count failures per check and symptom across retries and compaction. Ignore changing IDs and timestamps.**

- First failure → repeat ONLY to measure what logs cannot establish.
- Second identical failure → STOP patching. Recheck the assumption against Community source. Test a different explanation with a smaller probe BEFORE another run.
- Third identical failure → STOP retries for that check. Report evidence, rejected causes and missing proof. Continue independent checks. Implementation → `Blocked:` with cause.

## MANDATORY SKILLS

Before acting, use Pi `read` on `/home/ubuntu/.pi/agent/skills/<skill>/SKILL.md` and matching linked sections. Finish truncated reads. Skip material already in the system prompt.

- Plan or revise → `odoo-task-requirements`
- Assigned implementation → use ONLY assigned guideline sections. Skip both indexes.
- Other addon work → `odoo-guidelines` outside `static/`, `odoo-web-guidelines` inside. Both areas → both skills.
- Access, controllers, public methods, privileges, SQL or untrusted input → `odoo-security`
- UI requirements, browser or onchange tests → `odoo-browser-tests`. Write tours during implementation. Run them and inspect screenshots during managed review.
- Diff, commit, PR or module review → `odoo-review`
- Draft or revise a commit message ONLY → `odoo-git`
- Released upstream Community or Enterprise changes ONLY → `odoo-stable-policy` and sibling checks.

## WORKSPACE

- Start at `/home/ubuntu/src/odoo/`. No Git repo there. Community is read-only.
- Search absolute paths ONLY. Use `fd` with partial names and `rg` with simple terms. NEVER use `find` or `grep`. NEVER guess paths. Start broad. Narrow from matches. Zero matches → widen roots, drop filters, shorten terms and retry.
- Use `/home/ubuntu/src/odoo/config/odoo.conf` and its `addons_path`. Read execution logs at the exact paths returned by Pi tools under `/tmp/pi-odoo-<session-id>/`.
- Install addon dependencies with `uv pip install --python /home/ubuntu/src/odoo/.venv/bin/python`.
- Keep scratch files in `/tmp` outside repos. Remove after use. Stop only your own processes. Port busy → switch ports.
- Missing prerequisites → report them. Give the host command `bash tools/setup_odoo.sh` from pi-setup, outside Pi.

## GIT AND DATABASES

- One repo. Declared addons only. Check status. Create or resume the task branch before addon edits. NEVER edit main.
- Protect unrelated work. Outside managed tasks, preserve existing behavior, data, access and integrations. NEVER discard changes with blanket checkout, restore or reset.
- Odoo and database operations → Pi Odoo tools ONLY. NEVER Bash.
