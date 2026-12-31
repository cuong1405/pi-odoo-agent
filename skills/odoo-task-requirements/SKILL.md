---
name: odoo-task-requirements
description: Plan or revise a managed Odoo task only on user request.
---

1. Read AGENTS.md, [schema](requirements.schema.json) and [example](requirements.example.json). Inspect addons. Ask the user about ambiguous business rules.
2. Inspect read-only. Never change addons, Git, databases or services.
3. Pin base branch and commit. List absolute canonical addon paths in one repo. First addon selects QA database.
4. One outcome per ID, dependencies first. MUST for requirements. SHOULD for preferences. Quote user or cite `implied: <reason>`.
5. Preserve every constraint. Write business checks as state, action, observable result. Audit each outcome as directed in the planning prompt. Before confirmation, match every confirmed cleanup finding to a specific Remove or Rewrite check, scoped file and applicable guideline sections.
6. Fill each scope entry using the planning prompt and its two indexes.
7. Keep changes empty and review null. Pi stores progress and reviews separately. On revision preserve IDs. Change only requested commitments.
8. Use the absolute draft path in the system prompt. Follow the planning prompt to finish.
