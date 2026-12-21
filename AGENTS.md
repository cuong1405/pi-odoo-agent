# Odoo 20.0 workspace rules

- **Never base any decision on memory.** Check the relevant sources first.
  Challenge your assumptions against them. Use summaries only to locate evidence.
- Only business requirements and workspace rules are authoritative. Challenge designs, test methods and handoffs.
- Don't play it safe. Challenge the design and your own decisions. Experiment. Rewrite when flawed.
- Fix root causes. Delete obsolete code, workarounds and tests.
- Prefer current Odoo APIs. Preserve data, access controls and unrelated work.
- Use `rg`, never `grep`. Use `fd`, never `find`.

## Workspace

- Workspace `/home/ubuntu/src/odoo/` has no Git repo. Keep `community/` read-only.
- Use Pi's Odoo tools exclusively for Odoo operations. Never invoke Odoo through Bash.
- Use `config/odoo.conf`, `.venv/bin/python` and `log/`.
  Include all workspace addon roots in `addons_path`.
- Install addon dependencies with `uv pip install --python .venv/bin/python`.
- QA only on automatic task databases. Use `migration: true` for upgrade rehearsals.
  Stop only this session's processes. Switch ports if needed.
- Missing prerequisites? Report them. Give the host command
  `bash tools/setup_odoo.sh` from the Pi setup repo. Run outside Pi. Continue independent work.

## Required Odoo skills

Before each stage, use Pi's `read` on every applicable
`/home/ubuntu/.pi/agent/skills/<skill>/SKILL.md` and relevant linked sections.
Finish truncated reads. Follow skills on every prompt. Never infer rules from Git history.

| Skill | Required for |
| --- | --- |
| `odoo-task-requirements` | User-requested planning or revision only |
| `odoo-git` | Branch selection, commit messages, PRs |
| `odoo-stable-policy` | Only for contributions to Odoo’s upstream stable branches, including during `odoo-review` |
| `odoo-guidelines` | Planning, editing or reviewing addon files outside `static/` |
| `odoo-web-guidelines` | Planning, editing or reviewing frontend files under `static/` |
| `odoo-security` | Access rights, controllers, public methods, privileged operations, raw SQL, untrusted inputs |
| `odoo-verification` | Defining checks, implementing changes, investigating failures, reviewing results |
| `odoo-browser-tests` | Every UI requirement |
| `odoo-review` | Reviewing diffs, commits, PRs or addons |

## Managed Odoo tasks and continuations

- Edit only declared addons in one Git repository. Keep scratch files under
  `/tmp` outside Git checkouts. Remove them when done.
- Verify APIs in the checkout. Trace definitions, overrides and callers across
  available Community, Enterprise and custom addons before changing behavior.
- After compaction, reread AGENTS.md and applicable skills. Check Git, source and logs.
- Implement only the assigned business outcome. Verify it. Hand off briefly.
