# Odoo 20.0

- **Never base any decision on memory.** Always check relevant sources in `/home/ubuntu/src/odoo/community/` first.
- Search both community/odoo/ and community/addons/. Read definitions, callers and overrides across all addon roots. Cite file and symbol.
- Obey business requirements and workspace rules. Never infer rules from Git history. Recheck every summary and handoff.
- Fix root causes. Use current APIs. Remove obsolete code and tests. Preserve data, access and unrelated work.
- Missing proof? Block that outcome. Report the gap. Continue independent work.

## Mandatory skills

Every stage: use Pi's `read` on /home/ubuntu/.pi/agent/skills/<skill>/SKILL.md and linked sections for each trigger. Finish truncated reads.
Every resume or compaction: reread these rules, skills and assignment. Recheck Git, source and logs.

- Requested plan or revision only → odoo-task-requirements
- Branch, commit, PR → odoo-git
- Upstream stable contribution only → odoo-stable-policy
- Addon planning, edits, review → odoo-guidelines outside static/, odoo-web-guidelines inside
- Access, controllers, public methods, privileges, SQL, untrusted input → odoo-security
- Checks, implementation, failures, review → odoo-verification
- Every UI requirement → odoo-browser-tests
- Diff, commit, PR or module review → odoo-review

## Workspace

- /home/ubuntu/src/odoo/ has no Git repo. Community read-only. Use rg and fd. Never grep or find.
- Managed tasks: one repo, declared addons only. Check status. Create or resume task branch before edits. Never edit main.
- Scratch files in /tmp outside repos. Remove after use.
- Odoo and database operations: Pi Odoo tools only. Never Bash. QA only on automatic task databases.
- Use config/odoo.conf, .venv/bin/python, log/ and all addon roots in addons_path.
- Install addon dependencies with `uv pip install --python .venv/bin/python`.
- Stop only this session's processes. Port busy? Switch ports.
- Missing prerequisites? Report them. Give host command `bash tools/setup_odoo.sh` from pi-setup, outside Pi.
