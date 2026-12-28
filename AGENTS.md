# Odoo 20.0

## SOURCE AND DEBUGGING

- Resume or compaction → recheck instructions, contract, assignment, handoff, Git, source and logs.
- Check Community first. Search `/home/ubuntu/src/odoo/community/odoo/` and `/home/ubuntu/src/odoo/community/addons/`. Trace definitions, callers and overrides across ALL configured addon roots. Cite absolute file paths and symbols.
- Failure → read the full log and failing test. Trace the real entry point through Odoo and custom code. Reproduce with Pi Odoo tools. Prove the cause BEFORE editing code or expectations.
- NEVER invent APIs, historical IDs, migration states or fixtures to justify a fix. Check source, Git history and runtime evidence. Report unresolved gaps. Continue independent work.

## MANDATORY SKILLS

Before acting, use Pi `read` on `/home/ubuntu/.pi/agent/skills/<skill>/SKILL.md` and matching linked sections. Finish truncated reads. Skip material already in the system prompt.

- Plan or revise → `odoo-task-requirements`
- Assigned implementation → use ONLY assigned guideline sections. Skip both indexes.
- Other addon work → `odoo-guidelines` outside `static/`, `odoo-web-guidelines` inside. Both areas → both skills.
- Access, controllers, public methods, privileges, SQL or untrusted input → `odoo-security`
- Implementation, tests, debugging, upgrades or review → `odoo-verification`
- ANY UI requirement → `odoo-browser-tests`
- Diff, commit, PR or module review → `odoo-review`
- Draft or revise a commit message ONLY → `odoo-git`
- Released upstream Community or Enterprise changes ONLY → `odoo-stable-policy`. Custom addons → NEVER apply stable policy or check sibling branches.

## WORKSPACE

- Start at `/home/ubuntu/src/odoo/`. No Git repo there. Community is read-only.
- Search absolute paths ONLY. Use `fd` with partial names and `rg` with simple terms. NEVER use `find` or `grep`. NEVER guess paths.
- Search broadly. Narrow from actual matches. Zero matches → widen roots, drop filters, shorten terms and retry.
- Use `/home/ubuntu/src/odoo/config/odoo.conf`, its `addons_path` and `/home/ubuntu/src/odoo/log/`.
- Install addon dependencies with `uv pip install --python /home/ubuntu/src/odoo/.venv/bin/python`.
- Keep scratch files in `/tmp` outside repos. Remove after use. Stop only your own processes. Port busy → switch ports.
- Missing prerequisites → report them. Give the host command `bash tools/setup_odoo.sh` from pi-setup, outside Pi.

## GIT AND DATABASES

- One repo. Declared addons only. Check status. Create or resume the task branch before addon edits. NEVER edit main.
- Preserve data, access, integrations, other outcomes and unrelated work. NEVER discard changes with blanket checkout, restore or reset.
- Odoo and database operations → Pi Odoo tools ONLY. NEVER Bash. QA only on automatic task databases.
