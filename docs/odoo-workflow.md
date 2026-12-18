# Odoo workflow reference

Run host commands from the pi-setup repository. See the [quick start](../README.md) for installation.

## Host setup details

| Area | What setup handles |
|---|---|
| Ubuntu 24.04+ | Checks build tools, Python headers, PostgreSQL, LDAP, SASL and SSL development libraries, file identification, Git, Bubblewrap, ffmpeg, Chrome or Chromium, Node.js, npm, Pi and uv. Installs missing host packages on Ubuntu. Other Linux systems need these host tools supplied separately. |
| Python | Creates `/home/ubuntu/src/odoo/.venv` with Python 3.12 if absent. Accepts an existing Python 3.12–3.14 virtualenv. Uses `uv pip install --python` with both checkout requirements files, including the populate addon's Faker pins, plus Ruff, websocket-client and watchdog. Checks installed dependencies with `uv pip check`. |
| Verifier | Checks Pylint 4, Pygments and Community's npm packages, including ESLint, Prettier and lint-staged. Rebuilds a missing or incompatible private installation and refreshes changed configuration. Hooks and dependencies stay outside the source trees. |
| PostgreSQL | Checks the maintenance connection, server version, role, available pg_trgm and optional unaccent when enabled, plus pg_dump and psql via PGPATH or PATH. Queries are read-only. Ubuntu setup installs missing clients. Use your existing PostgreSQL server. |
| Browser | Uses Odoo's native browser discovery, with the Ubuntu snap executable as a fallback. The sandbox must expose the selected binary. See the [browser skill](../skills/odoo-browser-tests/SKILL.md#setup). |

Keep `/home/ubuntu/.local/bin` on PATH for user-local tools. Restart Pi after setup.
The installer leaves existing Odoo code, config, database roles, credentials
and sandbox mounts under your control. It reports problems that need host or
database administration. Use PostgreSQL 16+ with a role able to create and
drop its own disposable databases. On a remote server, provision matching
extension packages there.
For new workspaces, install the instructions, skills and extensions below too.

By default the private verifier lives at
`/home/ubuntu/src/odoo/.pi-odoo-checks/current`. Set `ODOO_CHECK_TOOLS` to the same
parent directory for setup and Pi to relocate it. Setup honors `ODOO_SKILLS_DIR`
and `ODOO_LOG_DIR`. For a manual verifier-only refresh or rebuild, use
`bash tools/setup_odoo_checks.sh refresh` or `bash tools/setup_odoo_checks.sh rebuild`.

The sandbox mounts `/home/ubuntu/.pi` and `/home/ubuntu/src/odoo`, so a symlink into this
repo would dangle inside it. The agent can edit both locations (read-write mounts), so after a
session run `diff -r extensions /home/ubuntu/.pi/agent/extensions` and `diff AGENTS.md /home/ubuntu/src/odoo/AGENTS.md`.

`describe_screenshot` models can be overridden with
`PI_VISION_MODELS="provider/modelId,provider/modelId"` (split on the first `/`).

## Running Odoo operations

Install `odoo-tools.ts`, the complete `odoo_tools/` directory and
`require-review-gate.ts` together. Reload Pi after copying them. The tools
extension owns execution and shell routing. All nine tools are available
before the requirements file exists. Diff checks use HEAD until a contract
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
`test_fs_attachment` database in this example. A focused `odoo_test` or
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
Tools with an `action` accept an optional `args` list. Each entry is
one `--flag` or `--name=value`. Repeat an option to pass multiple values.
Use the options listed for that action. Omit `args` or use `[]` for actions
such as `status`, `list`, and `stop`. Options are validated locally before
the tool launches Odoo.
Only full verification takes an explicit `database` and it must match the shared task database.
The model sees concise results and paths to details. Execution tools run sequentially.
Pi registers each tool directly alongside `read`, `bash`, `edit` and `write`.
Each contributes a one-line tool entry, a usage rule and an argument schema.
See the [complete CLI mapping](odoo-cli.md) for native flags, defaults
and workflow limits.

| Tool | When to use | Example inputs in addition to `addons` |
|---|---|---|
| `odoo_module` | Inspect `status` or `list`, then `install` or `upgrade`. Preview install, upgrade or uninstall with `--dry-run`. | `{"action":"upgrade","args":["--dry-run"]}` |
| `odoo_shell` | Execute multiline Python with the full ORM, reproduce workflows or prepare fixtures. | `{"user":"base.user_admin","code":"print(env.user.company_id.name)"}` |
| `odoo_test` | Run addon tests, focus on a class or method, select a Python tag, or use `selector: "hoot"` for JS. Modes include `run`, `install`, `upgrade`, `standalone`, `registry` and `suite`. | `{"selector":"TestLoan.test_confirm","mode":"upgrade"}` |
| `odoo_verify` | Run final checks after the gate requests review and you address findings. | `{"database":"test_loan"}` |
| `odoo_server` | Start a loopback session for manual QA and stop it after diagnosis. | `{"action":"start","args":["--dev=qweb","--dev=access"]}` |
| `odoo_populate` | Generate synthetic records, resume a session or duplicate model records. | `{"action":"generate","args":["--blueprint=base.fake_partners","--seed=42","--scale=0.1","--jobs=2"]}` |
| `odoo_db` | Initialize a QA database, dump, load, inspect or apply neutralization SQL, or drop after review. | `{"action":"neutralize","args":["--stdout"]}` |
| `odoo_i18n` | Activate languages with `loadlang`, import translations, or export addon terms to logs. | `{"action":"export","args":["--language=vi","--language=fr"]}` |
| `odoo_source` | Check edits, lint Python, scaffold, count lines, preview source migrations or check JS. | `{"action":"upgrade_code","args":["--from=19.0","--to=20.0"]}` |

### Choose an operation

- **Module lifecycle.** Check the baseline with
  `{"addons":["/srv/addons/loan"],"action":"status"}`. Both `status` and `list`
  take only `addons` and `action`, with optional empty `args`.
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
- **Interactive QA.** On `odoo_server start`, pass `--http-port=8069` to select a port,
  `--dev=qweb` for QWeb debugging or `--max-cron-threads=0` to pause scheduled
  jobs for that server. Stop it with the same `addons` and `action: "stop"`.
  Use `--limit-time-real=300` to change the timeout or
  `--log-handler=odoo.http:DEBUG` for a native logging rule.
- **Focused tests.** Set `selector` to a class, method, `hoot`, a file such as `tests/test_loan.py`,
  or native expressions such as `tags:standard:TestLoan,-slow`.
  Pi scopes unqualified expressions to the selected addons. Pass a directory in `screencasts` for browser
  diagnosis. For verbose logging on test or shell calls, pass
  `{"debug":["odoo.http","odoo.sql_db"]}`. For server calls use `--debug=odoo.http`.
  Pass `screenshots` or `screencasts` to change the capture directory for one
  test or full verification run. Shell, tests, and full verification also
  accept native `log_handler` rules.
- **Module-changing tests.** Define a function taking `env` in an imported
  `tests/test_*.py` file and decorate it with `@standalone('my_tag')` from
  `odoo.tests`. Import helpers such as `install` and `uninstall` from
  `odoo.tests.test_module_operations` in that test. Odoo forbids module changes
  in ordinary transactional tests. Run `odoo_test` with
  `{"mode":"standalone","selector":"my_tag"}` to execute the functions in a fresh
  Odoo shell on a disposable install. Omit the tag for all standalone tests
  in the addon. Check these separately before full verification.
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
  Use `lint-diff` or `format-diff` for JS since the task base, `lint-all` or
  `format-all` for addon JS, and `format-staged` for the Git index.
  Inspect previews and apply selected edits with Pi's edit and write tools.
- **Inbound mail.** Write routing assertions in the addon's `tests/` using
  `MailCase` from `odoo.addons.mail.tests.common` and its `format_and_process()`
  helper, or call `self.env['mail.thread'].message_process()` directly with a
  synthetic message. Mock outgoing mail, check the resulting record or thread
  and run the test with `odoo_test`. This covers addon behavior without requiring
  XML-RPC, mail transport credentials or an interactive server.

Stop the session's server before using the database, running tests or verifying.

### Odoo shell

Pass `addons` and multiline `code`. Each call starts a fresh `odoo-bin shell`
on the shared `test_<module>` database. Python imports and the full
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
verification because it invalidates review evidence.

Pi exposes the operation schemas directly. An injected task adds a short workflow
section and routes recognized Bash launches of native commands, scripts and
checks to the dedicated tools. The hook covers common invocations and does
not provide shell isolation. Use `read` to inspect files and `git grep` to trace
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
| `odoo/tests/test_module_operations.py` | Import lifecycle helpers in standalone addon tests |
| `addons/mail/static/scripts/odoo-mailgate.py` | External mail adapter. Use the mail test helpers for addon routing |
| `addons/web/tooling/enable.sh`, `refresh.sh` | Host setup in the private checks directory |
| `addons/web/tooling/hooks/pre-commit` | Run its `format-staged` npm task on a private index |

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

During implementation choose the relevant checks for the selected `addons`.

| Tool | Additional arguments | Checks |
|---|---|---|
| `odoo_source` | `{"action":"check-diff"}` | Python compilation, changed-line Ruff, Odoo Pylint, XML, JS, CSS/SCSS, manifest and native static checks |
| `odoo_test` | `{"mode":"registry"}` | Disposable install with registry lint and applicable view, Hoot registration, asset, demo and translation checks |
| `odoo_test` | `{"mode":"suite"}` | Upgrade the populated database and run addon tests, Hoot and visual tests. Add `"visual":true` to require screenshots. |

Run `odoo_verify` at the end of the task. Outside managed tasks it checks working
changes against HEAD. For managed review, reread `odoo-review` when prompted,
review the diff and fix findings. Then pass all contract
addons in order and the shared database (for example, `"database":"test_loan"`).
The verifier repeats all three stages and records the result. For UI work add
`"visual":true` and inspect every screenshot with `describe_screenshot`.

Tests and live QA try Odoo's default port (8069) and fall back to
a free port if occupied. An explicit `port` must be free. The verifier drops only the random scratch
database it creates. Keep the task database populated until the review completes.
The checker verifies installation and test execution. The `odoo-verification`
skill covers business scenarios, populated upgrades and failure diagnosis.
The `odoo-browser-tests` skill covers visual expectations for UI requirements.

Native lint cases are discovered with Odoo's test loader. Package checks apply
to each target addon and file checks to changed files. For installation checks,
`scoped_lint.py` selects the addon's declarations, including extensions of
existing models. Odoo loads dependencies to resolve inherited methods, relations,
views and bundles. Only the selected addons' demo data is checked. The runner avoids
repository-wide scans, upstream license defaults, external website tests and
linter self-tests. Hoot test files trigger a separate browser selection with
actual assertion counts.
The gate checks recorded outcomes without requiring a particular Odoo tool.
Use `odoo_verify` for a combined final check. When run during review, failures
must be resolved and returned screenshots inspected before saving the verdict.

Run the native checker integration tests after setup without a database.

```bash
ODOO_RC="$HOME/src/odoo/config/odoo.conf" \
  PYTHONPATH="$HOME/src/odoo/community:$PWD/extensions/odoo_tools" \
  /home/ubuntu/src/odoo/.venv/bin/python -B tests/test_odoo_checks.py
```

## Task review

For each task, `odoo-task-requirements` records acceptance checks and maps each
area of work to Odoo guideline sections in `/home/ubuntu/src/odoo/log/<task>_requirements.json`.
When `commitPlan` is empty and Pi tries to finish, `require-review-gate` requests a fresh `odoo-review`
and checks the results in the same file using the skill's JSON schema.

Set `addons` to the ordered list of canonical absolute module directories.
The gate pins that list and checks edits, tool calls and the combined Git diff.
Pi can write and edit temporary scripts and other scratch files under `/tmp`.
Addon and Git checkout restrictions still apply there. Dependencies outside
the list remain read-only. Start a fresh contract when
changing the addon list. The former singular field is no longer accepted.

Record each acceptance criterion once in `requirements`. Map guideline sections
in `scope`. Append assumptions, corrections and progress to `changes`.
Pi can revise the scope map while retaining existing guideline references. Each
accepted update protects the added requirements and checks through reload.
The original set and the expanded set must each reach 90%, with every MUST
passing. Changing an existing commitment requires a user-injected revision.

The gate freezes the plan for review. Save the review after the final checks
and required screenshot inspections. The gate checks the saved
file, including reviews saved by allowed scripts. Code fixes need fresh checks
and a new submission, with no extra JSON fields.

Install the extension, the full requirements skill directory, and `AGENTS.md`
together. To resume an older contract, inject the skill and rewrite the bound
file using the current example. Preserve the base, IDs, checks, exclusions and
history. Move any separate acceptance criteria into requirements, planning
reads into scope and assumptions into changes. List remaining commits in
`commitPlan` and reset `review` to null.

The skill, schema and review gate share one review contract. `review.guidelinesRead`
contains normalized skills-relative Markdown paths, including the skill directory
(for example `odoo-guidelines/guidelines/orm.md`), without section anchors. During
review use successful `read` tool calls; shell commands are not freshness evidence.
Reads from installed skills or the official checkout's `skills/` directory count
under the same relative path. `ODOO_SKILLS_DIR` can override that checkout directory.

Repeated identical problems
without successful code edits stop automatic retries after three recurrences, even
if the agent alternates between blockers or rewrites review metadata.
The task stays open and the agent reports that review
did not pass. Inject `odoo-task-requirements` again to resume review.

### Managed task compaction

Plan small commits up front in `commitPlan`. Keep remaining steps current and
append progress, check outcomes and commit hashes to `changes`. Save progress
before committing and reconcile it with Git on resume. During review record
fixes only in `review`.

The gate attempts compaction after a shell batch commits in the task repository,
including review fixes. Use one commit per batch. Short contexts with no safe
cut retain their history. The token threshold still applies between commits.

The gate checks context after a completed tool batch and before a queued
review continuation. It compacts above **245,760 tokens** during both
implementation and review. That leaves 16,384 tokens in a simulated 262,144-token
budget. Smaller model windows lower the trigger by the same reserve.
Unknown usage skips the check. Pi's own overflow recovery remains enabled.

During a running turn, Pi keeps roughly 20,000 recent tokens. The gate asks
for a fresh summary of at most 200 words covering only undocumented facts
needed to continue. **Never base any decision on memory.** Check the relevant
sources first.

After compaction, Pi must reread the workspace `AGENTS.md` and the active
requirements file when present. The gate reminds Pi without blocking edits.
Finish truncated reads with the indicated offsets. Other applicable skills,
Git state and source checks remain required by the workspace instructions.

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
Managed tasks use the same compaction budget during these retries.
Ordinary sessions compact at 20,000 tokens or when usage is unknown. Invalid requests, authentication, and billing errors
stop immediately. A new run, model change, or session shutdown cancels pending
recovery. A successful Kilo response or new user prompt resets both retry counts.
Recovery runs in interactive and RPC sessions.

Install the provider with `pi install git:github.com/Kilo-Org/kilo-pi-provider`
and restart or reload Pi. The recovery extension warns at startup if Pi has no
Kilo provider registered. Use
`PI_AUTO_RECOVER=0` to disable recovery, or `PI_AUTO_RECOVER_MAX` and
`PI_AUTO_RECOVER_COOLDOWN_S` to adjust the shorter waits.
