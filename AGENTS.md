# Odoo 20.0 workspace rules

- **Never base any decision on memory.** Check the relevant sources first.
  Use summaries only to locate evidence. Recheck decisions against current sources.
- Use `rg`, never `grep`. Use `fd`, never `find`.
- The pwd is `/home/ubuntu/src/odoo/`. Resolve workspace-relative paths from here.
- The Odoo 20.0 Community checkout at `/home/ubuntu/src/odoo/community/` is read-only.
- Use only task-owned `test_<module>` databases for QA.
  Stop only processes started by this session. Choose another port if necessary.
- Use the registered Pi tools for Odoo operations.
- Use `/home/ubuntu/src/odoo/config/odoo.conf` for baseline Odoo settings. Include the
  addon roots used by the workspace in `addons_path`.
- Use `/home/ubuntu/src/odoo/.venv/bin/python` for Odoo. Keep logs in `/home/ubuntu/src/odoo/log/`.
  For addon-specific Python packages use
  `uv pip install --python /home/ubuntu/src/odoo/.venv/bin/python`. If tool prerequisites
  are missing, report the issue and the host command `bash tools/setup_odoo.sh`
  from the Pi setup repository. Run host setup outside Pi. Continue independent work.

## Required Odoo skills

At each stage, identify every applicable skill below. Each is required when
its conditions apply, including on ordinary prompts. Before starting that work,
use Pi's `read` tool to open `/home/ubuntu/.pi/agent/skills/<skill>/SKILL.md` and the
relevant linked sections. Continue truncated reads to the end. Follow the
instructions in those files. Never infer conventions from repository history
or model memory.

| Skill | When to read it |
| --- | --- |
| `odoo-task-requirements` | When starting or resuming an injected task or changing commitments. |
| `odoo-git` | Before choosing a branch, writing a commit message, or preparing a PR. |
| `odoo-stable-policy` | Before planning and reviewing changes targeting a released Odoo branch. |
| `odoo-guidelines` | Before planning, editing, or reviewing addon files outside `static/`. |
| `odoo-web-guidelines` | Before planning, editing, or reviewing frontend files under `static/`. |
| `odoo-security` | Before designing or reviewing access rights, controllers, public methods, privileged operations, raw SQL, or untrusted inputs. |
| `odoo-verification` | When defining checks, implementing changes, investigating failures, or reviewing results. |
| `odoo-browser-tests` | For every UI requirement. |
| `odoo-review` | Before reviewing a diff, commit, PR, or addon. Reread on each review-gate request. |

## Managed Odoo tasks

For prompts that inject `odoo-task-requirements` and their automatic
continuations, keep repository changes within the declared addon directories
in one Git repository. You may write and edit scratch files under `/tmp`
outside addons and Git checkouts.
Use the first addon for the shared QA database name. Follow the skill and review gate.

- Verify Odoo APIs in the checkout. Before changing existing behavior, trace
  its definition, overrides, and consumers across available Community,
  Enterprise, and custom addons.
- After compaction or a scope change, reread AGENTS.md, the active contract
  and applicable skills. Check the Git state, source and verification evidence
  before continuing. Complete truncated reads before editing.
- Preserve unrelated work and existing tests, permissions, and acceptance
  criteria. Commit verified changes in small steps and remove temporary files.
