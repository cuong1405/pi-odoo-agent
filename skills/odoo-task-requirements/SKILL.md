---
name: odoo-task-requirements
description: Plan or revise a managed Odoo task on user request.
---

Read AGENTS.md, the [schema](requirements.schema.json) and [example](requirements.example.json).
Inspect the addons. Resolve business ambiguity with the user.

- One business outcome per ID, dependency order. Preserve explicit user constraints.
  MUST for required outcomes. SHOULD for preferences. Exclude only what the user excludes.
- Cite the user's words or `implied: <reason>`. Write checks as state, action, observable result.
  Keep designs, APIs and test methods out of commitments.
- Pin base branch and commit. List absolute canonical addon paths in one repo.
  First addon selects QA database.
- For each requirement, map each affected `area` in its `scope` to the exact `guidelines`
  sections and `community/` files to inspect. Read them first. Trace definitions and callers.
  Use skill-relative guidelines and workspace-relative Community paths. Keep these references
  separate from business checks.
- Start with empty `changes` and null `review`. On revision preserve history and stable IDs.
  Change commitments only as directed. Reset `review` to null.

Inspect with `read` or read-only Bash commands. Quote regexes and globs.
Example: `rg -n 'def (create|write)' community/addons/website -g '*.py' | head -40`.
Use `write` or `edit` only on `/home/ubuntu/src/odoo/log/<task>_requirements.json`.
Revise the same file. Stop after saving.
