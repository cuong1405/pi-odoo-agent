# Odoo workflow reference

Run host commands from the pi-setup repository. See the [quick start](../README.md) for installation.

## Host setup details

| Area | What setup handles |
|---|---|
| Host | Ubuntu 26.04, user `ubuntu`. Install missing apt packages, Chromium snap, managed Pi, uv and the Kilo provider. |
| Community | Fetch only the pinned commit into `~/src/odoo/community`. Follow the workspace rule to keep Community read-only. |
| Config | Generate `config/odoo.conf` once from `tools/odoo.conf.in`. Include Community and any existing `~/src/odoo/enterprise` and `~/leonixvn/leonix-tutorials/addons`. The latter needs an explicit sandbox mount. |
| Python | Install CPython 3.13 in `~/src/odoo/.uv-python` and create `.venv`. Install both Community requirements files, Ruff, websocket-client and watchdog. |
| PostgreSQL | Use Ubuntu's `18/main` cluster in `/var/lib/postgresql/18/main`, port 5432, socket `/var/run/postgresql`. Create the local `ubuntu` role with CREATEDB if absent. Leave existing roles unchanged. |
| Browser | Use `/snap/chromium/current/usr/lib/chromium-browser/chrome` inside the sandbox. |
| Pi | Install the launcher in `~/.local/bin`, configure Bash paths and tmux aliases, copy the workspace rules, extensions, custom skills and pinned Community skills. |
| Verifier | Check Pylint 4, Pygments and Community's npm packages. Rebuild missing or incompatible packages outside the source trees. |

By default the private verifier lives at
`/home/ubuntu/src/odoo/.pi-odoo-checks/current`. Set `ODOO_CHECK_TOOLS` to the same
parent directory for setup and Pi to relocate it. Setup honors `ODOO_SKILLS_DIR`. For a manual verifier-only refresh or rebuild, use
`bash tools/setup_odoo_checks.sh refresh` or `bash tools/setup_odoo_checks.sh rebuild`.

Odoo tools write execution logs, verification reports and source previews to
`/tmp/pi-odoo-<session-id>/`. Use the paths returned by the tools. Each
Bubblewrap launch has a private tmpfs. Logs survive `/reload` and compaction
and disappear when the sandbox exits. Sessions opened with `/new` in the
same sandbox use separate directories on that mount.

Database dumps, migration snapshots, upgrade markers and translation exports
use the same temporary session directory. Copy any artifacts you need to keep
before leaving the sandbox. Contract and progress files remain in the task
directory. In a new sandbox, prepare a new snapshot before rehearsing upgrades.

The sandbox mounts `/home/ubuntu/.pi` and `/home/ubuntu/src/odoo`, so a symlink into this
repo would dangle inside it. The agent can edit both locations (read-write mounts), so after a
session run `diff -r extensions /home/ubuntu/.pi/agent/extensions` and `diff AGENTS.md /home/ubuntu/src/odoo/AGENTS.md`.

`describe_screenshot` tries `kilo/nvidia/nemotron-3.5-super-vl:free` first,
then `codex-lb/gpt-6-luna`. Configure the image-capable `codex-lb` model
and credentials in Pi's model registry. Override the order with
`PI_VISION_MODELS="provider/modelId,provider/modelId"` (split on the first `/`).

## Manual updates

After pulling a committed update on the host, copy only the changed files.
For example, from the repository root:

```bash
cp AGENTS.md ~/src/odoo/AGENTS.md
cp extensions/require-review-gate.ts ~/.pi/agent/extensions/
cp extensions/odoo_tools/check_addon.py ~/.pi/agent/extensions/odoo_tools/
cp skills/odoo-browser-tests/SKILL.md ~/.pi/agent/skills/odoo-browser-tests/
```

Remove retired files by exact path with `rm` and empty directories with
`rmdir`. Use `/reload` in Pi after updating extensions or skills.
Reserve host setup for the initial installation.

## Guideline checks

The six Community skills and their README are unchanged copies of Community
`530bc278`. The installer replaces managed Community links with local copies.
Keep those sources read-only.

For managed tasks, the review gate replaces Pi's default role, documentation,
model description, skill catalog and general tool tips with instructions for
the current phase. The workspace rules identify the Odoo skills to read.
The tool guide follows the tools available in the session. Implementation
shows only supported source actions. Ordinary Pi sessions keep their defaults.

When Pi receives the task planning skill, the review gate places both
“Read it when” tables first in the system prompt. Design the final layout of
all target addons. Map each outcome to one scope entry per affected file,
including planned files and addons. Use addon-relative paths such as
`controllers/main.py`. Prefix each path with its addon name for multiple
addons. Cite only matching sections, for example
`odoo-guidelines/guidelines/controllers.md#controllers`.
At acceptance Pi resolves every cited path and heading. No guideline is mandatory by default.

Implementation replaces the tables with the active outcome's cited sections
ahead of AGENTS.md. Each section appears once. Unresolvable references
produce a stop instruction. The next assignment replaces the selection.

Review replaces both tables and assignment sections with the complete
installed `odoo-review/SKILL.md` at the start of every system prompt, including
after compaction. Follow its `## Process` section. No separate read is required.
Returning to implementation removes the review instructions.

There are no guideline read or draft comparison blocks on addon edits,
writes, commits or verification. Existing task scope and review controls
still apply. Review the actual implementation against each applicable rule.
Only upstream changes to released Odoo Community or Enterprise branches use
`odoo-stable-policy`. A custom module stays custom on every Odoo version.

## Running Odoo operations

Install `odoo-tools.ts`, the complete `odoo_tools/` directory and
`require-review-gate.ts` together. Remove the obsolete standalone
`odoo-guidelines.ts` when upgrading manually. Reload Pi. The tools
extension owns execution and shell routing. Migration rehearsals require
a pinned contract base. Diff checks use HEAD until a contract
is recorded. After that, operations use the accepted addon list and Git
base even if the file needs repair. The gate validates the file at review.

Pass `addons` as an array of absolute module directories in one Git repository.
Use the same shape for one module. For example, install two related modules together.

```json
{
  "addons": [
    "/home/ubuntu/leonixvn/leonix-tutorials/addons/fs_attachment",
    "/home/ubuntu/leonixvn/leonix-tutorials/addons/fs_storage"
  ],
  "action": "install"
}
```

Odoo resolves dependency order. The first contract entry selects the shared
`test_fs_attachment` database in this example. An
`odoo_shell` call with only the storage path still uses that database.
Without a recorded contract the first path in the call selects the database.
Use one entry for a test file, translation import or pre-upgrade scripts.
Source previews run per addon. Shell and database operations run once.
For full verification pass all contract paths in order. Pi checks each
module's tests after upgrading them together and writes separate logs per run.

Live QA and test HTTP bind to loopback. Tools apply supported options per call.
Omitted options use the baseline or Odoo's defaults. See each tool's
description for the options it can override.
Relative screenshot and screencast paths resolve from Pi's working directory. Options apply to one call.
Tools with grouped CLI options accept an optional `args` list. Each entry is
one `--flag` or `--name=value`. Repeat an option to pass multiple values.
Use the options listed for that action. Omit `args` or use `[]` for actions
such as `status` and `stop`. Options are validated locally before
the tool launches Odoo.
Database names are automatic. Final verification always uses primary QA.

For addon upgrades within the workspace Odoo version, `odoo_migration`
manages a separate task database and a seeded ZIP snapshot. Use the same
addon paths in order throughout a rehearsal. The contract base supplies
historical addon code. Each upgrade restores the snapshot before applying
current code. Check the reported versions, script logs and business results.

The model sees concise results and paths to details. Execution tools run sequentially.
Pi registers each tool directly alongside `read`, `bash`, `edit` and `write`.
Each contributes a one-line tool entry, a usage rule and an argument schema.
See the [complete CLI mapping](odoo-cli.md) for native flags, defaults
and workflow limits.

| Tool | When to use | Example inputs in addition to `addons` |
|---|---|---|
| `odoo_migration` | `prepare` with fixture code, `upgrade`, then `check` with assertions. | `{"action":"check","code":"assert env.company.active"}` |
| `odoo_module` | Inspect `status` or `list`, then `install` or `upgrade`. Preview install, upgrade or uninstall with `--dry-run`. | `{"action":"upgrade","args":["--dry-run"]}` |
| `odoo_shell` | Execute multiline Python with the full ORM, reproduce workflows or prepare fixtures. | `{"user":"base.user_admin","code":"print(env.user.company_id.name)"}` |
| `odoo_verify` | Run optional checks after saving initial review results. | `{}` |
| `odoo_server` | Start a loopback session for manual QA and stop it after diagnosis. | `{"action":"start","args":["--dev=qweb","--dev=access"]}` |
| `odoo_populate` | Generate synthetic records, resume a session or duplicate model records. | `{"action":"generate","args":["--blueprint=base.fake_partners","--seed=42","--scale=0.1","--jobs=2"]}` |
| `odoo_db` | Initialize a QA database, dump, load, inspect or apply neutralization SQL, or drop after review. | `{"action":"neutralize","args":["--stdout"]}` |
| `odoo_i18n` | Activate languages with `loadlang`, import translations, or export addon terms to the session directory. | `{"action":"export","args":["--language=vi","--language=fr"]}` |
| `odoo_source` | Check edits, lint or format Python, scaffold, count lines, preview migrations, lint JS or preview JS formatting. | `{"action":"upgrade_code","args":["--from=19.0","--to=20.0"]}` |

### Choose an operation

- **Module lifecycle.** Check the baseline with
  `{"addons":["/srv/addons/loan"],"action":"status"}`. Use `list` for installed modules.
  Demo data follows the config when omitted. Use `--with-demo` or
  `--with-demo=false` to choose explicitly. Use `--skip-auto-install` to expose hidden dependencies or
  `--load-language=vi_VN` to load locales using their full Odoo codes. Upgrade accepts
  `--i18n-overwrite` for intentional replacement and `--pre-upgrade-scripts` for
  trusted addon-relative Python files to run before base loads. Keep these
  server options separate from `--dry-run` and `--outdated`. Use `reinit` only for
  debugging. It replays noupdate data, skips migrations and reinitializes
  installed dependents. Verify normal upgrade separately. Use `--outdated`
  for an upgrade conditional on a newer version. Use `uninstall` or
  `force-demo` on a disposable install. Only pass `--disposable=false` for an intentional uninstall or demo
  load on the populated QA database. An uninstall dry run previews the task DB.
- **Interactive QA.** Use the loopback URL returned by `odoo_server start`. Pass
  `--dev=qweb` for QWeb debugging or `--max-cron-threads=0` to pause scheduled
  jobs for that server. Stop it with the same `addons` and `action: "stop"`.
  Use `--limit-time-real=300` to change the timeout or
  `--log-handler=odoo.http:DEBUG` for a native logging rule.
- **Diagnostics.** For verbose shell logging, pass `{"debug":["odoo.http","odoo.sql_db"]}`.
  For server calls use `--debug=odoo.http`. Full verification accepts
  `screenshots` and `screencasts` directories. Shell and verification take
  `log_level` and `log_handler`. Grouped commands use `args` such as
  `["--log-level=info","--log-handler=odoo.http:ERROR"]`. Warnings remain visible
  without failing a run. Keep test result logging enabled for execution evidence.
- **Failures.** `odoo_verify` reports the failing test, source
  location and final exception or assertion diff when available. Follow the
  log path for the full traceback, omitted text or surrounding events.
- **Volume tests.** Run `odoo_populate` with `{"action":"prepare"}` to install
  the Odoo `populate` dependency on the QA database or upgrade it to rescan
  installed modules after adding blueprints. Use
  `generate` with a blueprint name or XML ID. Omit `--seed` for a random seed.
  Both `--scale` and `--jobs` default to 1. Use `--jobs=auto` for all CPU threads.
  Use `{"action":"resume"}` for the latest unfinished session or add `--session=7`.
  Both actions accept `--profile`. To copy existing data without a blueprint,
  use `{"action":"duplicate","args":["--models=res.partner","--models=product.template","--factors=2","--factors=1","--sep=_"]}`.
  A factor of 2 adds two copies. Odoo repeats the final factor for remaining models.
- **Database.** `init` accepts `--language`, `--country` and `--with-demo`. `dump` produces a
  ZIP with filestore by default. Use `--no-filestore` to exclude it or `--format=dump`
  for raw pg_dump output. `load` takes the trusted ZIP path from this task's
  dump as `--archive=PATH` and requires an absent database. Use `--move` to keep its UUID
  or `--neutralize` to apply integration cleanup during restore. For an existing DB
  inspect `neutralize` with `--stdout` before applying it without that flag.
  Check remaining integration settings before testing.
- **Translations.** Use `--language=vi` and `--language=fr` for `loadlang` or `export`.
  Default exports are POT without a language and PO with one. Choose `--format=csv` (requires a language) or `--format=tgz`. For `import` pass exactly one locale
  and one or more catalogs, e.g. `{"action":"import","args":["--language=vi","--file=i18n/vi.po"]}`.
  Use `--overwrite`
  only when existing translations should be replaced.
- **Source.** Use `scaffold` at an unused addon path with `--template` set to
  `default` or `theme`. Use `cloc` with `--verbose` for per-file counts.
  Pass `--paths=models` and `--paths=views` to count selected directories.
  For `upgrade_code`, choose one `--script` filename or an inclusive range starting
  at `--from` with optional `--to`. Use `--glob` to select files and `--dry-run` to list
  changes. The access converter uses temporary copies of dependency sources.
  Use `python-lint-diff` to compile changed Python files, run Ruff on changed
  lines and run Odoo Pylint on those files. Use `python-lint-all` to check
  all tracked and non-ignored untracked Python files in each selected addon.
  Both actions leave files unchanged.
  Use `python-format-diff` or `python-format-all` for the same file selections.
  Ruff rewrites whole files in place, including unchanged lines. Review the diff.
  Use `js-lint-diff` or `js-format-diff` for JS since the task base and
  `js-lint-all` or `js-format-all` for addon JS. JS formatting produces a preview.
  Inspect previews and apply selected edits with Pi's edit and write tools.
- **Inbound mail.** Write routing assertions in the addon's `tests/` using
  `MailCase` from `odoo.addons.mail.tests.common` and its `format_and_process()`
  helper, or call `self.env['mail.thread'].message_process()` directly with a
  synthetic message. Mock outgoing mail, check the resulting record or thread
  and verify it during review with `odoo_verify`. This covers addon behavior without requiring
  XML-RPC, mail transport credentials or an interactive server.

Stop the session's server before using the database, running tests or verifying.

### Odoo shell

Pass `addons` and multiline `code`. Each call starts a fresh `odoo-bin shell`
on the primary database by default. Python imports and the full
[Odoo 20 ORM](https://www.odoo.com/documentation/20.0/developer/reference/backend/orm.html)
are available. Use `env` for the current environment and `self` for its user.
Use `env.ref(xmlid)` or `env['model']` to obtain recordsets. Search domains,
inspect fields and defaults, group results, change company or context, update
relations with `odoo.fields.Command`, and call model methods or wizards.
Use `print` for output. The tool returns a summary and the full log path.

```json
{"addons":["/srv/addons/loan"],"user":"base.user_admin","code":"partners = env['res.partner'].search([], limit=2)\nprint(partners.mapped('name'))"}
```

Code starts as Odoo's native superuser unless you pass a non-superuser
`res.users` XML ID as `user`. Always select the actual actor for access checks.
This is trusted Python with process privileges. Stay within the task database
and avoid filesystem edits, secrets and external effects. The shell rolls back
pending changes on exit. Explicit commits and external effects persist.
Use `env.cr.commit()` only to keep intended QA data. Run code before final
verification so the checks reflect any changes to fixtures.

Pi exposes the operation schemas directly. A managed task adds a short workflow
section and routes recognized Bash launches of native commands, scripts and
checks to the dedicated tools. The hook covers common invocations and does
not provide shell isolation. Use `read` to inspect files and `rg` with absolute paths to trace
callers. For migration previews, select the exact script filename from the
Community checkout's `odoo/upgrade_code/` directory. Use `owl3-migration.py`
for Owl 3 components or `19.4-00-ir-access.py` for access rules.

### Community checkout coverage

Checked against Odoo 20.0 commit `530bc2789e2f5df794cc30f6daa50624db65e5c0`
and the [Odoo 20 CLI reference](https://www.odoo.com/documentation/20.0/developer/reference/cli.html).
The tool names group related operations. Odoo exposes `neutralize` and
`duplicate` as top-level commands. The first runs under `odoo_db`, the second
under `odoo_populate`. Database cloning and renaming require a second database
name and fall outside this workflow. The local server covers `start` with the
task database and loopback address. Pi supplies usage instructions inline.

| Community entry point | Use for custom addons |
|---|---|
| `odoo-bin` | Native CLI commands using per-call options and scoped targets |
| `odoo/cli/upgrade_code.py` | Standalone CLI or migration API on private source copies |
| `odoo/tests/test_module_operations.py` | Standalone module operations are unsupported |
| `addons/mail/static/scripts/odoo-mailgate.py` | External mail adapter. Use the mail test helpers for addon routing |
| `addons/web/tooling/enable.sh`, `refresh.sh` | Host setup in the private checks directory |

The Pi tools wrap Odoo commands, plus the verification workflow and the
Community npm tasks for JavaScript. The checkout already includes `addons/populate/scripts/distributions.webp`.
Its plotting script checks Odoo's generator math independently of addon data.
Other exclusions include upstream icon generation, CLA statistics, library
examples and self-tests, web tooling removal and reload, repository-wide
lint, deployment, production obfuscation, packaging, host setup and IoT.
Run `CheckoutCoverageTest` after updating Community to detect changes to the
command names, positional arguments, aliases, shared and command-specific
options, addon requirements, scripts and web tasks.

## Automated verification

Complete the [host setup](../README.md#prepare-ubuntu) first.

During implementation, write tests and hand off without running the suite.
Use static checks, lint, formatting, scratch scripts in `/tmp` and simple
`odoo_shell` probes. Other Odoo tools and source actions are blocked.

Implementation uses `setpriv` and Linux Landlock for Bash and Odoo subprocesses.
Bash can write to existing contract addon directories, `/tmp` and the task
repository’s `.git` directory. Use ordinary Git commands on the task branch.
Stage only assigned changes and follow `odoo-git` when drafting the message.
Use `write` to create the first file of a new addon. Source tools can write
only to the selected contract addons and scratch; ORM probes get scratch only.
Keep the checkout and workflow state outside `/tmp`. Pi records progress itself.

| Tool | Additional arguments | Checks |
|---|---|---|
| `odoo_source` | `{"action":"check-diff"}` | Python compilation, changed-line Ruff, Odoo Pylint, XML, JS, CSS/SCSS, manifest and native static checks |

Pi hides and blocks `odoo_verify` during planning and implementation.
When the gate requests `odoo-review`, review the diff against the business scope.
Save the initial verdicts before running tests. If needed, run `odoo_verify`
with all contract addons in order.
The verifier runs static checks first, then fresh-install registry checks and finally the populated upgrade suite. Stop on failure and return the affected requirements for correction. Never retry unchanged failures. It is unavailable outside managed review. Use the
[browser skill](../skills/odoo-browser-tests/SKILL.md) to select user journeys
that need end-to-end verification. Inspect the captured PNGs with
`describe_screenshot` and verify saved records before passing UI checks.

Tests and live QA let Odoo bind a free loopback port with `--http-port=0`.
Only `odoo_verify` accepts an explicit `port` override. The verifier drops only the random scratch
database it creates. Keep the task database populated until the review completes.
Use the backend and frontend `tests.md` guidelines for test design.
Reviewers trace failures using AGENTS.md and compare observed outcomes
with the contract. Use `odoo_migration` for missing upgrade evidence.

Native lint cases are discovered with Odoo's test loader. Package checks apply
to each target addon and file checks to changed files. For installation checks,
`scoped_lint.py` selects the addon's declarations, including extensions of
existing models. Odoo loads dependencies to resolve inherited methods, relations,
views and bundles. Only the selected addons' demo data is checked. The runner avoids
repository-wide scans, upstream license defaults, external website tests and
linter self-tests. Hoot test files trigger a separate browser selection with
actual assertion counts.
The gate checks recorded outcomes without requiring a particular Odoo tool.
Reuse valid results and rerun affected checks after fixes.

Each review round allows three `odoo_verify` calls. Calls count at launch,
including failures, cancellations and cached results. Reloading or revising
verdicts preserves the count. A fresh review after correction starts over.
Pi runs Odoo tools sequentially within a session.
Use one session at a time for each QA or migration database. Separate Pi
processes can otherwise modify the same database concurrently.
`verification.json` tracks only reusable full verification reports. A failed
run never publishes a report. Changed inputs or missing logs permit a new run.

Run the offline policy tests with
`PYTHONPATH=extensions/odoo_tools python3 -B tests/test_testing_policy.py`.

Run the native checker integration tests after setup without a database.

```bash
ODOO_RC="$HOME/src/odoo/config/odoo.conf" \
  PYTHONPATH="$HOME/src/odoo/community:$PWD/extensions/odoo_tools" \
  /home/ubuntu/src/odoo/.venv/bin/python -B tests/test_odoo_checks.py
```

## Managed tasks

Inject `odoo-task-requirements` to plan or revise a task. Send plain follow-ups
to steer an unfinished task, even after `/reload`. Steering preserves the current
assignment and review progress. Use a separate session for unrelated work.

Pi creates `~/.pi/agent/odoo-tasks/<pi-session-id>/` and supplies the absolute path to
`requirements.json`. Edit that draft with Pi tools, Bash or Python. Keep
`changes` empty and `review` null. Use the exact execution log paths returned by the tools.
Pi copies an existing planning session’s draft from its old log path on reload.

Keep each task in its original Pi session. On reload, Pi restores the phase
and pending queue from that session's history.
Use `/resume` to reopen that session. Forks and clones cannot continue the
parent contract. Use `/new` for a different task. Existing tasks keep their
original directories. Pi checks `requirements.json` against the digest in
session history on reload. A missing or mismatched accepted contract stops
the workflow. Restore the accepted file before reloading.

Business outcomes and
workspace rules govern decisions. Keep acceptance checks observable. Treat
scope references, handoffs, technical choices and test methods as revisable.
Audit existing code and tests for each requested outcome, including unchanged
files and previously completed outcomes on revisions. For every requirement,
keep observable business checks and map each necessary change to a scoped
file, applicable guidelines and an explicit acceptance check. Remove names
what disappears and why; Rewrite also names its minimal replacement; Add
identifies a behavior gap and the smallest addition needed. Include how to
verify each result. Omit inapplicable categories. For example:

> Remove the cron model and method assertions from `tests/test_structure.py`
> in `test_reporting_menu_loads_evaluation_views`: `test_cron_definition`
> already checks both. Verify that only the cron test checks this wiring and
> that the reporting test still verifies menu access and available views.

List canonical addon directories in one repository. The first selects the QA
database. Other addons are read-only. Keep scratch files under `/tmp` outside
Git checkouts.

### One outcome per context

Each prompt starts with its phase assignment. `AGENTS.md` supplies the shared
scope and test rules across phases. Meet the acceptance checks with minimal
code and follow the assigned Odoo guidelines. Prefer native behavior.
In scope, keep only what the contract,
verified dependencies, security, data integrity or upgrade compatibility
require. Delete dead code, duplicate paths and obsolete tests rather than
layering fixes on top. Apply the same standard in planning and review.

Use the full contract for context. Investigate only the assigned requirement
and its acceptance checks. Add, rewrite or remove code and tests only for
that outcome and only in its listed areas. Trace dependencies elsewhere
when needed to understand the assigned behavior. Keep them read-only.
If a check requires changes outside scope, report the check and missing
area as blocked. Leave unrelated defects, even in a shared file, to review.
Hand off without edits when the scoped implementation already complies.

Planning stays active across contract saves, tool calls and compaction.
Ask for missing information and wait. A question leaves planning active,
even after saving a draft. After all edits, reread the contract and verify
the requested changes. Call `odoo_confirm_plan` when complete and end the turn.
Pi ignores the wording of the reply. Confirmation applies only to that
revision and is cleared by steering, reload or interruption. Pi checks
the saved contract at settlement before starting the next phase. Queued
messages take priority over dispatch. Interruptions leave planning active.
Pi validates the final JSON, target repository, base commit, IDs, file scope
and guideline sections. `PLAN_REJECTED` returns the error for automatic repair.
Three consecutive identical failures pause planning. The accepted
`requirements.json` is the only contract. During revision, edit the temporary
`draft.json` supplied by Pi. Rejection leaves the accepted file intact.
Acceptance atomically replaces it with the validated draft. Pi keeps no
historical contract files.

When a revision passes validation, Pi matches requirements by ID. It queues
unfinished, new and changed outcomes in the revised order. Changes to the
description, priority or acceptance checks reopen an outcome. Citation and
scope edits alone preserve completion. Removed IDs leave the queue.
Changing the Git baseline requeues every ID.

Pi keeps earlier handoffs and flags shared files for review. The reviewer
must check every current ID, even when the revision needs no implementation.

Each assignment contains one outcome,
its scope, checks, addon paths, the previous handoff and any failure
for that ID. Each requirement’s `scope` maps each affected `area` to `guidelines`
sections. Pi lists the affected paths in `task-resume` and supplies the assigned
guidelines only in the system prompt. Read AGENTS.md and any additional applicable skills.
Trace additional callers and overrides as needed.

Commit any changes and hand off tests for review. On success, start the final reply with
`Handoff:` and briefly state the outcome, commit if any, decisive evidence and remaining checks,
dependencies or limitations. Omit repeated acceptance checks, work narration and raw logs.
Pi saves the full handoff without a character limit.
Use the same format when existing behavior already meets the requirement.

```text
Handoff: Implemented one survey per loss. Added a repeat-run test for review.
```

Use `Blocked: <reason>` to stop and keep the current assignment pending.
A missing prefix, empty handoff or oversized reply triggers a correction prompt.

On clean addons, Pi takes the ID from the assignment and labels the handoff
`Committed` or `No commit` using the recorded commit state. It appends the ID
and handoff to `progress.json` and saves remaining IDs in Pi session history.
Older single-file tasks retain their integrated evidence format. Each assignment and fresh review drops prior conversation entries
without a model summary. Pi handles automatic compaction at its normal threshold during tasks.
Manual and overflow compaction remain available.

### Review and corrections

Save the structured report in `review.json` beside the contract. If any ID fails, name the failed
IDs and blockers in chat. Pi reopens them. For a clean review, reply in four
short lines covering the reviewed branch and commit, pass count, business
outcome, verification evidence and limitations, Git status and contract path.

Follow the `odoo-review` process from scratch. Map every changed file from the
diff using the guideline indexes. Open each mapped section even if the contract
already lists it. Complete the rules and merits passes before recording findings.

Write `{"results": ...}` to `review.json`. The example below shows the value of
`results`. Record one verdict per requirement.
Mark unproven checks failed. Link each defect to every failed ID it affects.
Use the exact section from `guidelinesRead` or `judgement` for a merits finding.
Use `diff` for changed code and the commit hash read for code outside the diff.
The final `guidelinesRead` array represents the skill’s **Guidelines read:** line.

```json
{
  "verdicts": [
    {"id": "AUTH-01", "passes": false, "evidence": "Expected access denied. The portal user changed the loan."}
  ],
  "findings": [
    {
      "ids": ["AUTH-01"],
      "file": "models/loan.py",
      "line": 42,
      "defect": "The action writes through sudo before checking access.",
      "scenario": "A portal user confirms another customer's loan by RPC.",
      "fix": "Write as the caller and enforce the loan record rules.",
      "guideline": "judgement",
      "revision": "diff"
    }
  ],
  "guidelinesRead": ["odoo-guidelines/guidelines/orm.md#recordsets-domains-and-context"]
}
```

For an all-pass report, save an empty `findings` array. Keep the list of sections
read. Older verdict arrays remain readable during corrections. Replace them
with a structured report at the next review.

A fresh, complete report unlocks `odoo_verify`. Reuse passing
evidence across review rounds.
Revise verdicts as evidence changes. When the reviewer stops, Pi
uses the latest saved results.

The gate checks for verdicts saved after review started and verifies Git scope. Invalid reports
stay with the reviewer. Failed outcomes return to implementation in contract
order. Each correction’s `task-resume` includes every finding whose `ids` contains
the assigned ID, in report order. Shared findings include all affected IDs.
After all corrections, review the full task again. Automatic corrections pause
only when every remaining finding has persisted through three consecutive
correction rounds. Match requirement ID, file, scenario and defect, ignoring
line shifts, revision, verdict evidence and proposed fixes. A new or returning
finding gets its own retry budget. Invalid reports have a separate retry limit. The task
stays open. Send a plain message to resume.

## Testing the extensions

Run the isolated extension lifecycle tests with Node 22.20 or later built
with TypeScript stripping support and the npm-installed `pi` on PATH.
The tests use Pi's argument validator and TypeBox.

```bash
node --test tests/*.test.mjs
```

The tests use mock timers and temporary Git repositories. They run offline without an Odoo database.

The optional requirements-to-review integration test runs the native verifier
against a disposable PostgreSQL instance. Set `PI_ODOO_E2E_WORKSPACE` to an
Odoo workspace with the verifier installed and `PI_ODOO_E2E_PG_SOCKET` to that
instance's Unix socket directory under `/tmp`. The test creates and removes its
own `test_repo` database and requires that name to be free.

```bash
node --test --test-name-pattern='bounded review with native' tests/require-review-gate.test.mjs
```

## Kilo recovery

`auto-recover` resumes Kilo sessions after Pi's own retries finish.
Kilo's [gateway implementation](https://github.com/Kilo-Org/cloud/pull/8456) uses
a shared hourly quota per signed-in account. The extension handles the signed-in
quota response by retrying every 10 minutes for up to 7 attempts (70 minutes of
waits). It also uses those waits for a free model if Pi retains only Kilo's plain
429 rate-limit message. It resumes directly to save a model request. Kilo's
signed-out quota response prompts the user to sign in or wait for the reset.
Other transient Kilo errors get waits of 60, 120, and 240 seconds.
All sessions resume directly without checking token usage or compacting context.
Invalid requests, authentication, and billing errors
stop immediately. A new run, model change, or session shutdown cancels pending
recovery. A successful Kilo response or new user prompt resets both retry counts.
Recovery runs in interactive and RPC sessions.

The host installer includes `git:github.com/Kilo-Org/kilo-pi-provider`. The recovery extension warns at startup if Pi has no
Kilo provider registered. Use
`PI_AUTO_RECOVER=0` to disable recovery, or `PI_AUTO_RECOVER_MAX` and
`PI_AUTO_RECOVER_COOLDOWN_S` to adjust the shorter waits.
