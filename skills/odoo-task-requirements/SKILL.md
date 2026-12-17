---
name: odoo-task-requirements
description: >-
  Start or resume an Odoo task in one repository, record its business requirements,
  and adapt the implementation plan as work reveals new facts.
---

# Task requirements

Start or resume the task when the user injects this skill. A mention or a skill
read alone cannot start one. Reopen the existing file on resume. Use a new
injection to change existing commitments only when the user requests that change.
During implementation, update the plan as discoveries change the work.

`odoo-review` checks the work against the house rules and on its merits. This skill does the
same two passes on the **prompt** before implementing the new or changed requirements.
Where `odoo-review` maps changed files to guideline sections, this
skill maps the files the task will need; where the review hunts for the input that breaks a
hunk, this skill hunts for the input that breaks a requirement. The one difference is the
output: a requirements file, the only thing the final review (`odoo-review`, run by the review
gate) is checked against. A requirement that is not in the file is not reviewed, and the
review is recorded in the same file; there is no separate report.

The house rules live in the sibling skills, read fresh for every task:

| Sibling skill | Covers |
| --- | --- |
| `../odoo-guidelines/SKILL.md` | every file outside `static/`; its table maps file types to sections in `guidelines/` |
| `../odoo-web-guidelines/SKILL.md` | every file under `static/`: JavaScript, Owl templates, SCSS, hoot tests |
| `../odoo-security/SKILL.md` | controllers, `ir.access` rows, `sudo()`, raw SQL, `eval`, public or RPC-callable methods |

## Process

1. **Scope.** Read the whole prompt. Pin the base commit and target branch. Identify
   each addon in scope. Read each `__manifest__.py`, related code and recent commits. For a new
   addon, choose its technical name and `depends`. Inspect dependencies, overrides
   and consumers across Community, Enterprise and custom addons as read-only references.
2. **Map.** Use the sibling skills' tables to map each file or area the task will
   create or change to the applicable Odoo guideline sections. For a new feature
   or module, map the target addon's architecture first. Every file maps to at
   least one section. Include Imports and Naming for Python, the web guidelines
   for `static/`, Tests for `tests/`, and `odoo-security` for security files and
   controllers. For changes to a released Odoo version, add `odoo-stable-policy`.
3. **Read.** Read every mapped guideline section before writing the first row.
4. **Rules pass.** Go through the stated requirements against the sections read, then add a
   row for every requirement the rules impose that the prompt does not state. Typical ones:
   access rights (ACL rows and record rules for every new model, who must not read or
   write), views, actions and menus for new models, translatable user-facing strings, demo
   data (shipped in the manifest `demo` key; tests must not depend on it), an upgrade (`-u`)
   on a populated database, tests named for the behaviour they check. Add only what the task
   touches; an unrelated area is not a requirement.
5. **Merits pass.** The rules are the floor, not the ceiling. For every requirement, hunt for
   the input or state that makes it wrong, as the author's most sceptical colleague would:
   empty and multi-record calls, archived records, multi-company, the wrong user or group,
   rounding and timezones, concurrency, the second run, cancel and reopen, an upgrade of a
   populated database, the cost at scale. Check that the Check you write would fail without
   the change. Then look at **code the task will touch but the prompt never mentions**: for
   every existing method, field, view, template or key the task changes or extends, find its
   consumers and overrides across every addons path (`git grep`) and add a row for each that
   can break. Give this pass the same legwork as the rules pass.
6. **Report.** Write the file (below). Every row carries a verbatim Source and a Check.
   Record each area in `scope` with its `guidelines`. List each guideline file read
   in `planningReads`. Use skills-relative paths such as `odoo-guidelines/guidelines/orm.md`.
   Only `scope[].guidelines` may include section anchors.

The mapping is complete when every file the task needs is mapped, every mapped section has
been read, every requirement has had both passes, and every row has its Source and Check.

## Released version vs master

A new custom addon on top of Odoo 20.0 follows the guidelines. A change inside an Odoo checkout
of a released version (`version_info` in `odoo/release.py` ends in `FINAL`) also follows
`../odoo-stable-policy/SKILL.md`: keep the diff minimal, match the surrounding code, no data
model change. Read that skill and add its rules as rows when the task changes Odoo itself.

## Version traps

Odoo's ORM and view syntax change between major versions (`attrs=`, `<tree>`, `name_get`,
`read_group` are gone from recent versions). Before a Check, row or assumption names an API or
attribute, confirm it exists in the checkout (`git grep` the ORM source or a usage at that
revision), not from memory.

## Where and format

Odoo tools are available during discovery. Before the contract is recorded,
diffs use HEAD and the first selected addon determines the QA database.

Write `/home/ubuntu/src/odoo/log/<task>_requirements.json` via the write tool. Use a short
lowercase task slug with underscores. Read [the schema](requirements.schema.json)
and copy the structure of [the example](requirements.example.json). Write plain
JSON without Markdown fences. Keep one file per task, outside the addon repository.

Set `addons` to a nonempty array of absolute module directory paths in one
Git repository. Use canonical paths and unique technical names. List only
modules in scope for edits. Other dependencies remain read-only. The first
entry selects the shared `test_<module>` database. Keep the order fixed.
For multiple addons use repository-relative scope paths so each area is
unambiguous. Keep `review` null until the gate requests it.
Plan the baseline, representative fixtures, populated upgrade and focused
checks as applicable.
Use the registered tool descriptions and the verification and browser skills to
choose checks for each requirement. Record the expected business outcome.

## Writing the requirements

- One behaviour per row, stated so that a reviewer can answer yes or no: "the list shows 3
  rows with Total = 120.00", not "the list works". Split a row that has an "and".
- **MUST** is what the prompt states or what a stated requirement cannot work without;
  **SHOULD** is a nice-to-have the prompt hints at, which includes most merits-pass rows.
  Never drop or downgrade a requirement because it is hard.
- **Source** is a short verbatim quote from the prompt, or `implied: <the requirement or
  guideline section it follows from>`. This is how a reviewer tells what was asked from what
  was invented; a row with neither is deleted.
- **Check** says how the row will be verified: a test name, a log line, a screenshot. A row
  with no possible check is too vague; rewrite it.
- Copy numbers, names, paths, versions and hashes exactly. Never round, rename or
  paraphrase them. Where the prompt gives the value to match (a measured value, a score), the
  row names how it is measured.
- Do not soften: "must" stays MUST, and a failure condition does not become a goal.
- Do not ask. Choose the interpretation closest to the stated requirement and to Odoo
  conventions, and record it under Assumptions.

## The review

When the gate requests a review, open `odoo-review/SKILL.md` again and follow it. The gate's
request starts the review's freshness window: earlier planning reads do not count. Use the
`read` tool successfully for every Markdown file listed below, including where the review
skill suggests `cat`; failed calls, mentions and shell commands do not count as read evidence.
Read the whole files, continuing in chunks
when needed. Installed skills and the official checkout's `skills/` directory use the same
relative paths; prefer the official guidelines if installed copies differ.

Edit only `review`; keep the task's requirements, priorities, checks and base commit intact.
After the gate requests review, follow `odoo-review`, fix findings and check the fixes.
For combined final verification, `odoo_verify` takes the entire `addons` array in order
and `database: "test_<first_module>"`. For UI work add `visual: true` and inspect every
returned PNG with `describe_screenshot`. Save the review after those checks.

- `results`: exactly one entry per requirement ID, with boolean `passes` and concrete
  `evidence` from fresh checks. Every MUST must pass. Meet the 90% threshold for
  both the original requirements and the complete set.
- `reviewedFiles`: exact repository-relative paths for every file changed since `base.commit`,
  including committed, uncommitted and untracked work.
- `guidelinesRead`: only guideline and skill instruction **Markdown files** read
  after the request. Use normalized skills-relative paths including the skill directory,
  such as `odoo-guidelines/guidelines/orm.md` or `odoo-review/SKILL.md`.
  Use forward slashes. Exclude absolute paths, dot segments, duplicate separators
  and section anchors. Use `requirements.schema.json` to format the review.
  Keep JSON and task files out of `guidelinesRead`.
- `findings`: use `[]` when none. Each finding records its ID, file, location, defect,
  scenario, fix, guideline or judgement, status, and `fixCommit` (a reachable commit for a
  fixed finding, otherwise `null`). At least 90% must be fixed with real fix commits.

Use the gate's next steps to recover: an invalid `guidelinesRead` entry needs a metadata
correction, while an unread Markdown guideline needs a successful `read` after the request.
Keep actual guideline entries and verify them; never remove a required guideline just to
silence the gate. Fix product or test failures and rerun their checks before updating evidence.
If the same problems recur three times without successful code edits, even across
alternating blockers, the gate stops
automatic retries. Report that review did not pass and what remains unresolved; the task
stays open until a user prompt resumes it. Metadata rewrites alone do not reset that counter.

Example review for the requirement in the example file:

```json
{
  "results": [{"id": "1", "passes": true, "evidence": "test_portal_write_denied passed with AccessError"}],
  "reviewedFiles": ["models/library_loan.py", "tests/test_library_loan.py"],
  "guidelinesRead": ["odoo-guidelines/guidelines/orm.md"],
  "findings": []
}
```

## Keeping it current

Before review, update the same file as soon as a discovery affects the work.
Continue in the same turn. Keep only details useful to the next step.

- Replace disproven `assumptions` with verified facts. For example, once the
  original addon installs, record the populated upgrade baseline.
- Revise `scope` within the declared addons. Read relevant guidelines
  before working in a new area and add their paths to `planningReads`.
- Add checks to existing rows or add a requirement with a new ID for a
  newly discovered business case. Keep all existing IDs, priorities, sources,
  descriptions and checks. Preserve the task, addons, Git base, acceptance
  criteria and exclusions. Append material decisions and reasons to `changes`.
- When a user changes a commitment, repeat the planning passes for the affected
  areas and save the complete revision with `review` reset to `null` in one
  write. Preserve stable IDs and append the reason to `changes`.
- Once review starts, edit only `review`. Record newly found defects in
  `review.findings`. After compaction, reopen the JSON and relevant skills.
