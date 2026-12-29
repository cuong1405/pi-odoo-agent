---
name: odoo-task-requirements
description: Plan or revise a managed Odoo task only on user request.
---

1. Read AGENTS.md, [schema](requirements.schema.json) and [example](requirements.example.json). Inspect addons. Ask the user about ambiguous business rules.
2. Inspect read-only. Never change addons, Git, databases or services.
3. Pin base branch and commit. List absolute canonical addon paths in one repo. First addon selects QA database.
4. One outcome per ID, dependencies first. MUST for requirements. SHOULD for preferences. Quote user or cite `implied: <reason>`.
5. Preserve every constraint. Write checks as state, action, observable result. Exclude designs, APIs and test methods.
6. Fill each scope entry using the planning prompt and its two indexes.
7. Start with empty `changes`. On revision keep IDs and history. Change only requested commitments. Always reset `review` to null.
8. Use `write` or `edit` only on /home/ubuntu/src/odoo/log/<task>_requirements.json. Revise in place. Follow the planning prompt to validate and finish.
