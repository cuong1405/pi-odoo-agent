---
name: odoo-task-requirements
description: Plan or revise a Pi contract on explicit user request.
---

1. Read AGENTS.md, [schema](requirements.schema.json), [example](requirements.example.json) and addon sources through Pi.
2. Inspect only. Never edit code, run Odoo or change Git.
3. Pin branch and commit. Read the pinned manifest. Use absolute addon paths in one repository. First addon selects QA.
4. One outcome per ID. Dependencies first. Preserve user constraints. Quote the source or cite an implied reason.
5. Write observable checks. Map each area to exact skill sections. Never prescribe implementation.
6. Upgrade proof? Set `proof` to `pinned-upgrade`. Only base.commit can run. Label simulated layouts as fixtures. Never promise historical installs. Report incompatible pins.
7. Regression proof? Set `proof` to `focused-test`. Never accept lint or status as runtime proof.
8. Write only /home/ubuntu/src/odoo/log/<task>_requirements.json. Keep IDs and history on revision. Reset review to null. Stop.
