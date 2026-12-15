# Odoo 20.0 workspace rules

- **Never base any decision on memory.** Check the relevant sources first.
- Treat `~/src/odoo/odoo/` (20.0) as read-only.
- Use only task-owned `test_<module>` databases for QA.
  Stop only processes started by this session. Choose another port if necessary.
- Use `~/src/odoo/.venv/bin/python` for Odoo. Keep logs in `~/src/odoo/log/`.
  For addon-specific Python packages use
  `uv pip install --python ~/src/odoo/.venv/bin/python`. If tool prerequisites
  are missing, report the issue and the host command `bash tools/setup_odoo.sh`
  from the Pi setup repository. Run host setup outside Pi. Continue independent work.

## Required Odoo skills

At each stage, identify every applicable skill below. Each is required when
its conditions apply, including on ordinary prompts. Before starting that work,
use Pi's `read` tool to open `~/.pi/agent/skills/<skill>/SKILL.md` and the
relevant linked sections. Continue truncated reads to the end. Follow the
instructions in those files. Never infer conventions from repository history
or model memory.

| Skill | When to read it and what to apply |
| --- | --- |
| `odoo-task-requirements` | At the start of an injected task, on resume, and when the user changes commitments. Record or reopen the single-addon contract and keep its plan current. |
| `odoo-git` | Before choosing or naming a branch, drafting or amending a commit message, or preparing a pull request. Follow its conventions for custom addons too. Ground each message in the task, diff, and test results. |
| `odoo-stable-policy` | When targeting a released Odoo branch, check which changes are allowed before planning the fix and again during review. |
| `odoo-guidelines` | Before planning, writing, or reviewing addon files outside `static/`, map each file to its guideline sections, including Python, ORM, XML, data, and tests. |
| `odoo-web-guidelines` | Before planning, writing, or reviewing frontend code and assets under `static/`, including JavaScript, Owl templates, SCSS, and Hoot tests. |
| `odoo-security` | Before designing or reviewing access rights, controllers, public methods, privileged operations, raw SQL, or handling untrusted input. Follow its audit steps for security reviews. |
| `odoo-verification` | When defining acceptance checks, implementing changes, investigating failures, and reviewing results. Verify business outcomes, including on a populated upgrade. |
| `odoo-browser-tests` | For every UI requirement, plan the browser checks, capture the relevant states, and inspect each screenshot with `describe_screenshot`. |
| `odoo-review` | Before reviewing a diff, commit, PR, or addon. When the review gate requests a review, read this skill and the applicable guidelines afresh and check the full diff against the contract. |

## Odoo tools

Use the registered Pi tools directly on ordinary prompts and managed tasks.
Pass the same custom addon **directory** as `addon` throughout. The tools
derive the task database from its name. Use `read` to inspect source and
`edit` or `write` for selected changes. Use the tools below for Odoo execution
instead of invoking Odoo, database utilities or linters through Bash.
Keep Odoo defaults unless the task requires an override. Pass options per call.
For dependencies outside Community and the addon's siblings, include their
parent directories in `addons_path` through final verification.

| Tool | When and how to use it |
| --- | --- |
| `odoo_source` | Preview `scaffold` at an unused addon path, count lines with `cloc`, or preview `upgrade_code` and JS changes before editing. |
| `odoo_module` | Check `status`, `install` a baseline and `upgrade` after schema or data edits. Use `dry_run` to preview lifecycle changes. Reserve `reinit` for debugging. |
| `odoo_db` | Use `init`, `dump` and `load` for QA database setup. Preview `neutralize` with `stdout: true`. Keep populated data through review. |
| `odoo_shell` | Execute full Python ORM workflows in `code`. Print results, select `user` for access checks and commit only intended fixtures. Pending changes roll back on exit. |
| `odoo_populate` | For volume tests, `prepare` the populate dependency and `generate` from a blueprint, `resume` a session or `duplicate` existing records. |
| `odoo_i18n` | Inspect terms with `export`, activate locales with `loadlang` and use `import` for targeted QA. Check shipped translations separately on install and upgrade. |
| `odoo_test` | Reproduce failures with a selector, file or test tags. Use `selector: "hoot"` for JS and `mode: "standalone"` for module-changing tests. |
| `odoo_server` | Use `start` for interactive diagnosis. Pass `port`, `dev` or `max_cron_threads` when needed. Use `stop` before shell calls, tests, database operations or full verification. |
| `odoo_verify` | Omit `database` for static checks. For review add `database: "test_<module>"`, plus `visual: true` for UI work. Inspect each returned PNG using `describe_screenshot`. |

## Managed Odoo tasks

Apply the rules below only when the latest user prompt injects `odoo-task-requirements`,
including automatic continuations of that prompt.

- Before deciding, read the task requirements, relevant Odoo guidelines and source code.
- Work on one addon per task. Record the contract before editing. Adapt the plan
  autonomously within that addon. Use the injected `odoo-task-requirements` skill
  for new tasks and user changes to existing commitments.
- Before writing or reviewing addon code, verify APIs in the checkout.
- Before extending or changing existing behavior, inspect its definition, overrides
  and consumers across available Community, Enterprise and custom addons.
- After compaction or a scope change, reopen the task file, skills, guidelines and source
  relevant to the next decision.
- Never weaken tests, permissions or acceptance criteria to pass a check.
- Commit verified changes in small steps. Preserve unrelated work, remove your temporary
  files and report any unresolved or unverified work.
