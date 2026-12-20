# Odoo 20.0 workspace rules

- **Never base any decision on memory.** Check the relevant sources first.
  Use summaries only to locate evidence.
- Don't play it safe. Challenge the whole business flow. Experiment aggressively.
  Rewrite from scratch when the design is wrong.
- Prefer current, native Odoo solutions. Delete obsolete code and tests.
- Preserve business requirements, data, access controls and unrelated work.
- Use `rg`, never `grep`. Use `fd`, never `find`.

## Workspace

- Work from `/home/ubuntu/src/odoo/`. It has no Git repository. Keep `community/` read-only.
- Use registered Pi tools for Odoo operations. Start from `config/odoo.conf`.
  Include all workspace addon roots in `addons_path`.
- Use `.venv/bin/python` for Odoo and `log/` for logs.
  Install addon dependencies with `uv pip install --python .venv/bin/python`.
- Use only task-owned `test_<module>` databases for QA.
  Stop only processes you started this session. Switch ports if needed.
- Report missing prerequisites. Give the host command `bash tools/setup_odoo.sh`
  from the Pi setup repository. Keep setup outside Pi. Continue independent work.

## Required Odoo skills

Before each stage, use Pi's `read` to open every applicable
`/home/ubuntu/.pi/agent/skills/<skill>/SKILL.md` and relevant linked sections.
Finish truncated reads. Follow the skills on every prompt. Never infer conventions
from Git history.

| Skill | Required for |
| --- | --- |
| `odoo-task-requirements` | Starting or resuming injected tasks, changing commitments |
| `odoo-git` | Branch selection, commit messages, PRs |
| `odoo-stable-policy` | Planning or reviewing changes targeting released Odoo branches |
| `odoo-guidelines` | Planning, editing or reviewing addon files outside `static/` |
| `odoo-web-guidelines` | Planning, editing or reviewing frontend files under `static/` |
| `odoo-security` | Access rights, controllers, public methods, privileged operations, raw SQL, untrusted inputs |
| `odoo-verification` | Defining checks, implementing changes, investigating failures, reviewing results |
| `odoo-browser-tests` | Every UI requirement |
| `odoo-review` | Reviewing diffs, commits, PRs or addons |

## Managed Odoo tasks

Apply these rules to injected `odoo-task-requirements` tasks and automatic continuations.

- Edit only declared addons in one Git repository. Keep scratch files under
  `/tmp` outside Git checkouts. Remove them when done.
- Verify APIs in the checkout. Trace definitions, overrides and callers across
  available Community, Enterprise and custom addons before changing behavior.
- After compaction or scope changes, reread AGENTS.md, the contract and applicable
  skills. Check Git, source and verification logs before continuing.
