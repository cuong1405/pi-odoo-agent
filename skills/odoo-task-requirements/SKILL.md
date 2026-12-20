---
name: odoo-task-requirements
description: Plan a managed Odoo task and commit one requirement at a time.
---

# Plan

Start or resume only on user injection or automatic continuation.
Read the [schema](requirements.schema.json) and [example](requirements.example.json).
Use `write` for one contract at `/home/ubuntu/src/odoo/log/<task>_requirements.json`
with a lowercase underscore slug.

- Mark business outcomes and explicit user constraints MUST.
  Reserve SHOULD for user preferences. Only user exclusions go in `outOfScope`.
- Give each independent outcome a stable ID and verbatim source or
  `implied: <reason>`. Order by dependency. Write `checks` as state, action, result.
- Pin the base branch and commit. List canonical absolute addon paths in fixed
  order in one repo. The first names the shared QA database.
- Trace dependencies, overrides and callers. Map `scope` to skills-relative
  guideline paths with section anchors. Start with `review` null.
- Keep assumptions, designs and test methods in `changes`. Revise them freely.
  Never turn an implementation choice into a requirement.

# Implement

1. Take the first unfinished requirement. Group only inseparable IDs.
   Implement and verify with [odoo-verification](../odoo-verification/SKILL.md).
2. Log the ID, results, blockers and deferred checks in `changes`.
   Commit separately from the contract update.
3. After compaction, reconcile the contract with Git, source and logs.
   Finish pending edits first. Deferred final checks can wait.

Update `scope` as needed. Add discovered business checks.
Change existing commitments, checks or exclusions only on user injection.
Keep IDs stable. Record why. Reset `review` to null for contract revisions.

Preserve `review.results` during fixes. Track fixes in `changes`.
End the turn once all requirements and fixes are committed.
