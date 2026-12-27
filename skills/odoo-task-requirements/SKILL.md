---
name: odoo-task-requirements
description: Plan or revise a managed Odoo task only on user request.
---

1. Read AGENTS.md, [schema](requirements.schema.json) and [example](requirements.example.json). Inspect addons. Ask the user about ambiguous business rules.
2. Inspect read-only. Bash for files and Git. Pi Odoo tools for Odoo. Never change addons, Git, databases or services.
3. Pin base branch and commit. List absolute canonical addon paths in one repo. First addon selects QA database.
4. One outcome per ID, dependencies first. MUST for requirements. SHOULD for preferences. Quote user or cite `implied: <reason>`.
5. Preserve every constraint. Write checks as state, action, observable result. Exclude designs, APIs and test methods.
6. Read the architecture section in odoo-guidelines and match the relevant “Read it when” rows in the addon and web indexes. Map each scope area to exact sections read. Use skill-relative paths with anchors. Never apply odoo-stable-policy to custom addons.
7. Start with empty `changes`. On revision keep IDs and history. Change only requested commitments. Always reset `review` to null.
8. Use `write` or `edit` only on /home/ubuntu/src/odoo/log/<task>_requirements.json. Revise in place. Save and stop.
