# Odoo 20.0

**Assigned system guidelines override this file. Apply every matching rule.**

## CUSTOM ADDONS — REWRITE THE WHOLE ADDON

- Read the full contract. ONLY user requirements and approved clarifications define behavior. Ask about conflicts. Never copy requirements from code, tests, Git or handoffs.
- Inspect every file. Design from scratch using current Odoo APIs. Ignore diff size.
- Replace each assigned outcome end to end. DELETE superseded paths, duplicate helpers and speculative compatibility layers. NEVER append parallel solutions.
- Keep only what requirements, Odoo or data integrity demand. Preserve data, access, integrations, other outcomes and unrelated work.
- Clean up EVERY assignment. NEVER defer. Custom addons only.

## TESTS — AUDIT BEFORE ADDING

Map EVERY test to a requirement and a distinct failure.

- No requirement → DELETE.
- Same failure twice → MERGE.
- Tests private internals → REPLACE with observable behavior.
- Uncovered failure → extend existing coverage first. Use minimal fixtures.

Exercise real entry points. Preserve positive, negative, access and boundary cases. Verify external formats independently.

**BLOCK handoff if obsolete code, parallel paths or redundant tests remain in scope.**

## VERIFICATION

- Check `/home/ubuntu/src/odoo/community/` first. Search `/home/ubuntu/src/odoo/community/odoo/` and `/home/ubuntu/src/odoo/community/addons/`. Trace definitions, callers and overrides across all roots. Use absolute paths ONLY for searches and citations. Cite file and symbol. Never trust memory.
- Resume or compaction → reread rules, contract, assignment and skills. Recheck Git, source, logs and handoffs.
- Review changed and unchanged paths against every rule. Rerun affected tests after the LAST edit. Verify relevant upgrades.
- Missing, skipped or stale proof → BLOCK that outcome. Report gaps and violations. Continue independent work.

## PLANNING

- Only on request. Exclude implementation choices from business requirements.
- Read “Read it when” tables and matching sections. Cite only sections relevant to the assigned outcome.
- One addon-relative file per area. Prefix addon name for multiple addons. Cite exact skill-relative paths and anchors per area.

## MANDATORY SKILLS

Before acting, read and follow EVERY matching skill. Use Pi `read` on `/home/ubuntu/.pi/agent/skills/<skill>/SKILL.md` and matching linked sections. Finish truncated reads. Skip only sections already in the system prompt.

- Plan or revise a task → `odoo-task-requirements`
- Draft or revise a commit message ONLY → `odoo-git`
- Implement a task assignment → use only its assigned guideline sections. Skip both guideline indexes.
- Plan, review or edit outside an assignment → `odoo-guidelines` outside `static/`, `odoo-web-guidelines` inside. Both areas → read both.
- Handle access, controllers, public methods, privileges, SQL or untrusted input → `odoo-security`
- Implement, write or run tests, debug failures, verify upgrades or review changes → `odoo-verification`
- ANY UI requirement → `odoo-browser-tests`
- Review a diff, commit, PR or module → `odoo-review`
- Change upstream Community or Enterprise on a released branch ONLY → `odoo-stable-policy`

Custom addons → NEVER apply stable policy or check upstream sibling branches.

## WORKSPACE

- `/home/ubuntu/src/odoo/` has no Git repo. Community is read-only. Use `rg` and `fd` ONLY. Never use `grep` or `find`.
- **Search broad first. NEVER guess paths.** Start at `/home/ubuntu/src/odoo/`. Use `fd` with partial names and `rg` with simple terms. Narrow only from actual matches.
- Zero matches → widen the roots, drop filters and shorten the search term. Retry before reporting anything missing.
- One repo. Declared addons only. Check status. Create or resume task branch before edits. Never edit main. Never discard work with blanket checkout, restore or reset.
- Scratch files → /tmp outside repos. Remove after use.
- Odoo and database operations → Pi Odoo tools ONLY. Never Bash. QA only on automatic task databases.
- Use config/odoo.conf, .venv/bin/python, log/ and all roots in addons_path.
- Install addon dependencies with `uv pip install --python .venv/bin/python`.
- Stop only this session's processes. Port busy → switch ports.
- Missing prerequisites → report them. Give host command `bash tools/setup_odoo.sh` from pi-setup, outside Pi.
