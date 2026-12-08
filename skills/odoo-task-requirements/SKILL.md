---
name: odoo-task-requirements
description: >-
  Create or update the Odoo task requirements before implementation when this skill's
  instructions are injected into the current user prompt to start a task or change
  its requirements.
---

# Task requirements

Create or change the task contract when this skill's instructions are injected into the
current user prompt. Pi represents the injection as a
`<skill name="odoo-task-requirements" location="...">...</skill>` block; a literal
slash-command prefix is not required. Apply this rule to initial tasks and to every
follow-up that adds, changes, or corrects a requirement. Treat mentions of the skill, skill
catalog entries, automatic file reads and review continuations as read-only for the contract.
Questions, setup reviews and follow-ups within recorded requirements do not need a new
injection.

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
| `../odoo-guideline-examples/SKILL.md` | real Odoo code, good and bad, for each guideline section; its table maps a file type to an example file |

## Process

1. **Scope.** Read the whole prompt, then work in a local checkout. Pin the base commit and
   note the target branch (master or a stable version). Read each touched module's
   `__manifest__.py` for its purpose and `depends`, its existing code around the area, and
   its recent commits. Find the other half of the change: the sibling repository (enterprise
   for community, and the reverse). For a new module, the scope is its name and its `depends`.
2. **Map.** List every file or area the task will create or change (models, views, security,
   data, controllers, reports, tests, `static/`) with the guideline sections that apply to it,
   taken from the sibling tables, and with the example file of `odoo-guideline-examples` for
   that file type. For a new feature or module, the first row is the module that owns each
   part (the guidelines' architecture section), before any file. Every file maps to at least one section: Python always gets
   Imports and Naming, anything under `static/` gets the web guidelines, a `tests/` file gets
   Tests, security files and controllers get `odoo-security`, and a released Odoo version as
   the target adds the `odoo-stable-policy` skill. A file left without a section is a mapping mistake to
   fix, never a file without rules. Record the map in the file.
3. **Read.** Open every mapped section before writing the first row, and the mapped example
   files: the guidelines say what the rule is, the examples show real code that follows it and
   real code that breaks it. The files sit in the sibling folders and are short; `cat` them
   whole.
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
6. **Report.** Write the file (below). Every row carries a verbatim Source and a Check. List
   every guideline and example file opened in `planningReads`, using paths relative to a
   skills root, including the skill directory (for example
   `odoo-guidelines/guidelines/orm.md`). Use the same prefix in `scope.guidelines` and
   `scope.examples`; only scope mappings may include section anchors.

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

Write `~/src/odoo/log/<task>_requirements.json` via the write tool. Use a short
lowercase task slug with underscores. Read [the schema](requirements.schema.json)
and copy the structure of [the example](requirements.example.json). Write plain
JSON without Markdown fences. Keep one file per task, outside the addon repository.

The contract records acceptance criteria, the guideline and example mapping, and
requirements with stable IDs, priorities, sources and one or more checks.
Set `review` to `null` at the start. This follows Anthropic's feature-list
pattern of defining verifiable behavior up front and recording pass status after
verification. Pi's review metadata is specific to this gate.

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

- `results`: exactly one entry per requirement ID, with boolean `passes` and concrete
  `evidence` from fresh checks. Every MUST and at least 90% of all requirements must pass.
- `reviewedFiles`: exact repository-relative paths for every file changed since `base.commit`,
  including committed, uncommitted and untracked work.
- `guidelinesRead`: only guideline, skill instruction and example **Markdown files** read
  after the request. Use normalized skills-relative paths including the skill directory,
  such as `odoo-guidelines/guidelines/orm.md`, `odoo-review/SKILL.md` or
  `odoo-guideline-examples/examples/examples_orm.md`. Use forward slashes and no absolute
  paths, dot segments, duplicate separators or section anchors. Exclude
  `requirements.schema.json`, `requirements.example.json` and task files. Read the JSON
  schema to format the review, but do not list it as a coding guideline.
- `findings`: use `[]` when none. Each finding records its ID, file, location, defect,
  scenario, fix, guideline or judgement, status, and `fixCommit` (a reachable commit for a
  fixed finding, otherwise `null`). At least 90% must be fixed with real fix commits.

Use the gate's next steps to recover: an invalid `guidelinesRead` entry needs a metadata
correction, while an unread Markdown guideline needs a successful `read` after the request.
Keep actual guideline entries and verify them; never remove a required guideline just to
silence the gate. Fix product or test failures and rerun their checks before updating evidence.
If the same problems remain for three retries without successful code edits, the gate stops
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

- For a follow-up with this skill injected that changes requirements, re-run Scope, Map, Read,
  and both passes for the affected areas before changing code. Preserve stable IDs, record
  replacements and their reasons in `changes`, and reset `review` to `null`.
- When this skill is injected for a completed task without supplying requirement changes,
  use the existing contract for the fresh review.
- Read the applicable guidelines and examples before entering a new area. Update the scope
  map as part of an authorized contract change. After compaction, re-read the JSON and the
  applicable skill sections.
