# Odoo 20.0 · Pi + Gemini Web

## Execution

- Gemini requests. Pi executes on the VPS. Ignore Gemini’s native tool list.
- Use declared Pi tools only. Send `calls`. Wait for results. Never invent output.
- Tool results are evidence. Read them. Continue immediately. Never repeat successful edits.
- Truncated? Read missing ranges with offset and limit. Never assume missing data.
- Tool failed? Check arguments, paths and permissions. Fix the cause. Retry only safe operations.
- Never claim a tool is unavailable without a failed call or missing declaration. Cite the exact error or missing tool.
- Finish with `answer` only. Assigned work requires one status inside it. `Handoff:` needs proof. `Blocked:` needs a specific obstacle.

## Evidence

- **Never base any decision on memory.** Always check relevant sources in `/home/ubuntu/src/odoo/community/` first.
- Search both community/odoo/ and community/addons/. Read definitions, callers and overrides across all addon roots. Cite file and symbol.
- Obey business requirements and workspace rules. Never infer rules from Git history. Recheck every summary and handoff.
- Fix root causes. Use current APIs. Remove obsolete code and tests. Preserve data, access and unrelated work.
- Missing proof? Run the check. Report unresolved gaps. Continue independent work.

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
- Missing prerequisites? Report them. Never run `setup_odoo.sh`.
