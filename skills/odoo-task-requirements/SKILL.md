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
- In each requirement’s `scope`, map each affected `area` to the exact `guidelines`
  sections you read. Use skill-relative paths with section anchors.
- Start with empty `changes` and null `review`. On revision preserve history and stable IDs.
  Change commitments only as directed. Reset `review` to null.

Use Bash and Pi’s Odoo tools for read-only inspection. Use only Odoo tools for Odoo operations.
Leave addon files, Git state, databases and running services unchanged.
Use `write` or `edit` only on `/home/ubuntu/src/odoo/log/<task>_requirements.json`.
Revise the same file. Stop after saving.
