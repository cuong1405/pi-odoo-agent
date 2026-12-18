---
name: odoo-task-requirements
description: >-
  Split an Odoo task into small features and keep its requirements
  and progress current through final review.
---

# Odoo task requirements

Only a user injection starts or resumes this workflow. A mention or skill read
does not start a task. Keep one contract outside the addon repository at
`/home/ubuntu/src/odoo/log/<task>_requirements.json` using a lowercase slug
with underscores. Read the [schema](requirements.schema.json) and
[example](requirements.example.json). Use the write tool for the initial JSON.

On resume or after compaction, reopen AGENTS.md, the bound contract and
applicable skills. Check Git status, commits, source and verification logs.
Reconcile interrupted updates before continuing. Use summaries only to locate
evidence. If review is active, resume the review directly.

## Plan the whole task

1. Read the full request. Pin the branch and base commit. List canonical
   absolute addon directories in one repository, with unique technical names.
   Keep their order fixed. The first selects the shared `test_<module>` database.
   Treat other dependencies as read-only. Inspect manifests, dependencies,
   overrides and consumers across Community, Enterprise and custom addons.
   For new addons choose the technical name and dependencies. Confirm APIs
   and syntax in the target checkout.
2. **Rules pass.** Map each planned file or area in `scope` to the relevant
   sections of `odoo-guidelines` or `odoo-web-guidelines` under static/.
   Include Python imports and naming, tests, `odoo-security` for access and
   trust boundaries, and `odoo-stable-policy` for released Odoo changes.
   Read mapped sections before writing rows. Record skills-relative paths
   with section anchors in `scope[].guidelines` only.
   Use repository-relative areas for multiple addons. Add applicable implied
   requirements such as permissions, translations, demo data and upgrades.
3. **Merits pass.** Look for counterexamples including unauthorized users,
   multiple companies, empty or batch calls, archived data, rounding, timezones,
   concurrency, repeat operations and scale. Trace affected consumers with
   Git searches and cover regressions. Plan a baseline, representative fixtures,
   populated upgrade and focused checks using the verification and browser skills.
4. Write one observable behavior per stable ID. Preserve exact names, numbers,
   versions and acceptance criteria. Mark explicit or necessary behavior MUST
   and agreed lower-priority behavior SHOULD. Both must pass review. Quote the source verbatim or use
   `implied: <requirement or guideline>`. Give each check an expected outcome
   that would expose a missing change. Record assumptions in
   `changes` and explicit exclusions in `outOfScope`.
5. Divide the task into small, independently testable features. In
   `commitPlan`, list them in dependency order with their requirement IDs,
   outcome and focused check. This is your working plan. Revise it as needed.
   Keep `review` null until the gate requests review.

## Implement one feature at a time

1. Select the next feature. Implement and verify only its requirements.
   Update the contract as facts change. Read and map new areas and add
   newly discovered checks or requirements. Keep `changes` short and current.
2. Before committing, save the verified outcome, the next feature and any
   essential blockers in the contract. Remove the verified step from the
   remaining plan. Commit this feature alone in its own tool batch. If the
   commit fails, finish that step before moving on.
3. A commit clears the previous conversation from active context. Reopen
   the instructions and contract, confirm the last change in Git and load
   only the material needed for the next feature. Do not reconstruct prior
   conversations or repeat finished features. Repeat until all requirements
   are verified, then finish to request review.

Preserve existing IDs, descriptions, sources, priorities, checks, guideline
references, exclusions, addons and base. Change commitments only on a new
user injection requesting a revision. Repeat both passes for affected areas
and save the full revision with stable IDs, the reason and `review: null`.

## Review the complete task

On each gate request, reopen `odoo-review/SKILL.md` with the read tool and
follow it fully. Review the whole diff from the base including committed,
uncommitted and untracked files. Fix findings, commit fixes and recheck
affected behavior. For combined verification use `odoo_verify` with all addons
in order and the shared database. For UI work use `visual: true` and inspect
every returned PNG with `describe_screenshot`.

Save only `review` after the final checks. Follow the schema.

- `results` covers every ID exactly once with a boolean verdict and concrete
  evidence. Every requirement must pass.
- `reviewedFiles` lists exact repository-relative paths for every changed file.
- `guidelinesRead` lists normalized skills-relative Markdown paths opened
  successfully with read after the request. Finish truncated reads. Prefer
  official checkout guidelines if copies differ. Exclude JSON and anchors.
- `findings` records defects and fixes, including weakened tests or requirements.
  Resolve open findings, explain flagged items and use an empty array if none.

Follow gate feedback. If retries stall, report the unresolved work and failed
review. The task remains open until the user injects this skill again.
