# Odoo 20.0

- **Never base any decision on memory.** Always check relevant sources in `/home/ubuntu/src/odoo/community/` first.
- Search both community/odoo/ and community/addons/. Read definitions, callers and overrides across all addon roots. Cite file and symbol.
- Obey business requirements and workspace rules. Never infer rules from Git history. Recheck every summary and handoff.
- Fix root causes. Use current APIs. Remove obsolete code and tests. Preserve data, access and unrelated work.
- Missing proof? Block that outcome. Report the gap. Continue independent work.

## Custom addon rewrites

- Rewrite each declared custom addon as a whole. The user's business requirements and approved clarifications are the sole authority for behavior. Treat the accepted contract as their record. Resolve omissions or conflicts with the user before changing scope.
- During planning, inspect every file, caller, override, integration, stored record and test relevant to the addon. Design the replacement from the required outcomes and current Odoo APIs. Identify unsupported assumptions and propose the complete replacement. Keep implementation choices out of the business contract.
- During implementation, read the full contract and assess the entire addon before editing. Build the replacement across the assigned outcomes. Replace obsolete paths in place. Delete superseded implementations, compatibility layers, duplicate helpers and redundant tests. Never append a parallel solution to avoid rewriting existing code. Diff size and sunk effort carry no weight.
- Account for every retained component against a requirement, current framework obligation or data integrity constraint. Preserve stored data, access boundaries, required integrations, other outcomes and unrelated work. Never discard work with a blanket checkout or restore. Verify migrations and upgrades where relevant.
- Read applicable rules before drafting. After a guideline block, redesign the rejected proposal even if it looked optimal. Apply the cited instructions, check the resulting diff against each one and test the final revision. Cosmetic edits and filler are forbidden.
- Review the entire replacement. Trace each outcome through every entry point. Reject leftover conflicting behavior, duplicate implementations, unsupported assumptions and guideline violations. Cite the rule, file, symbol and observed behavior. Never apply this rewrite mandate to upstream Odoo.

## Mandatory skills

Every stage: use Pi's `read` on /home/ubuntu/.pi/agent/skills/<skill>/SKILL.md and linked sections for each trigger. Finish truncated reads.
Every resume or compaction: reread these rules, skills and assignment. Recheck Git, source and logs.

- Requested plan or revision only → odoo-task-requirements
- Branch, commit, PR → odoo-git
- Only upstream Odoo Community or Enterprise changes on a released branch → odoo-stable-policy. Never apply it to custom addons, including those targeting a released version. Upstream sibling checks also apply only to upstream work.
- Addon planning, edits, review → odoo-guidelines outside static/, odoo-web-guidelines inside
- Access, controllers, public methods, privileges, SQL, untrusted input → odoo-security
- Checks, implementation, failures, review → odoo-verification
- Every UI requirement → odoo-browser-tests
- Diff, commit, PR or module review → odoo-review

Pi checks matching “Read it when” sections before changes, commits and managed verification. Read the listed paths using the supplied offset and limit, or read the complete files. Recheck the table for conditions Pi cannot infer. A read proves only that the text was returned. Apply each rule and verify the outcome.

## Workspace

- /home/ubuntu/src/odoo/ has no Git repo. Community read-only. Use rg and fd. Never grep or find.
- Managed tasks: one repo, declared addons only. Check status. Create or resume task branch before edits. Never edit main.
- Scratch files in /tmp outside repos. Remove after use.
- Odoo and database operations: Pi Odoo tools only. Never Bash. QA only on automatic task databases.
- Use config/odoo.conf, .venv/bin/python, log/ and all addon roots in addons_path.
- Install addon dependencies with `uv pip install --python .venv/bin/python`.
- Stop only this session's processes. Port busy? Switch ports.
- Missing prerequisites? Report them. Give host command `bash tools/setup_odoo.sh` from pi-setup, outside Pi.
