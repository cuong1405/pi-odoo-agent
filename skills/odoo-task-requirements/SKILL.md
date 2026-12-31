---
name: odoo-task-requirements
description: Plan or revise a managed Odoo task only on user request.
---

1. Read AGENTS.md, [schema](requirements.schema.json) and [example](requirements.example.json).
2. Pin base branch and commit. List absolute canonical addon paths in one repo. First addon selects QA database.
3. One outcome per ID, dependencies first. MUST for requirements. SHOULD for preferences. Quote user or cite `implied: <reason>`.
4. Scope each created, rewritten or deleted file once per outcome, including tests. Use addon-relative `area`; prefix the addon name for multiple addons.
5. Read and cite only matching “Read it when” sections in `guidelines`: `<skill>/guidelines/<file>.md#<anchor>`. No defaults.
6. On revision preserve IDs and baseline. Update `checks`, `scope` and `guidelines` for every confirmed finding. Keep `changes` empty and `review` null.
