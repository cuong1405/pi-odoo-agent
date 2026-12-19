---
name: odoo-task-requirements
description: Plan a managed Odoo task, commit one requirement at a time and record final review results.
---

# Plan the task

Start or resume only on user injection or its automatic continuations.
Read the [schema](requirements.schema.json) and [example](requirements.example.json).
Use `write` to create one contract at
`/home/ubuntu/src/odoo/log/<task>_requirements.json` with a lowercase underscore slug.

- Pin the base branch and commit. List canonical absolute addon directories
  in one repository in fixed order. The first selects the shared QA database.
- Trace affected dependencies, overrides and callers. Map each area in
  `scope` to the applicable skills-relative guideline paths with section anchors.
- Order requirements by dependency. Give each observable behavior a stable ID,
  a verbatim source or `implied: <reason>`, and checks that specify the starting
  state, user action and observable result. Separate outcomes that can fail
  independently.
  Mark essential behavior MUST and agreed lower-priority behavior SHOULD.
  Record exclusions in `outOfScope`, assumptions in `changes` and leave `review` null.

# Implement and commit

1. Pick the first unimplemented requirement. Group IDs only when inseparable.
   Implement it and run focused unit or integration checks using
   [odoo-verification](../odoo-verification/SKILL.md).
2. Update `changes` with the ID, observed results, blockers and any checks
   deferred to final review. Commit in a separate tool batch.
3. After compaction, reread AGENTS.md, the contract and applicable skills.
   Reconcile progress with Git, source and logs. Finish outstanding task changes
   before moving on. Pending final checks alone do not block the next ID.

Add discoveries as work progresses. Preserve existing commitments, checks,
guideline references and exclusions. Revise commitments only on explicit user
injection. Keep IDs stable, record the reason and reset `review` to null.

# Final review

Once all requirements are implemented, finish the turn to trigger the gate.
On each request, use `read` to reopen `odoo-review/SKILL.md` and follow it.
Review the full diff from the base, fix findings and complete final verification.

In the contract, update only `review`. Save `review.results` last with one
`passes` verdict and concrete `evidence` per ID. Every MUST and SHOULD needs
a passing result. Report blockers honestly if review stalls.
