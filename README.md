# pi-setup

Only the parts that are ours: the agent's instructions and its extensions. The sandbox script,
`odoo.conf`, skills and credentials are managed separately (the skills and bwrap script come from
Odoo's own setup).

## Host prerequisites

Check and install any missing prerequisites on the VPS before running the setup commands.

- Install Pi, Git, Node.js with npm, and `uv`. If you use the Odoo sandbox wrapper,
  install Bubblewrap and make sure Pi can access the Odoo workspace and its tools.
- Set up the Odoo 20 checkout, its Python virtualenv with Odoo's dependencies and
  Ruff, and the workspace's `odoo.conf`. The verifier expects Ruff alongside the
  virtualenv's Python.
- For database verification, set up PostgreSQL 16 or newer. The role from
  `odoo.conf` must be able to create and drop its own scratch databases. On the
  PostgreSQL server, install or confirm the availability of `pg_trgm` and, if
  enabled in Odoo's config, `unaccent`. Use the extension packages for the
  running PostgreSQL version if the server is missing them. Odoo attempts to
  enable these extensions when it creates a database. An existing task database
  may need `pg_trgm` enabled separately.
- For browser tests, install Chromium, expose the browser binary inside the
  sandbox, and install `websocket-client` in the Odoo virtualenv. See the
  [browser setup](skills/odoo-browser-tests/SKILL.md#setup).

## Install Pi extensions and skills

| File | Install to |
|---|---|
| `AGENTS.md` | `~/src/odoo/AGENTS.md` |
| `extensions/no-shell-file-edits.ts` | `~/.pi/agent/extensions/` |
| `extensions/describe-screenshot.ts` | `~/.pi/agent/extensions/` |
| `extensions/odoo-tools.ts` | `~/.pi/agent/extensions/` |
| `extensions/require-review-gate.ts` | `~/.pi/agent/extensions/` |
| `extensions/odoo_tools/` | `~/.pi/agent/extensions/odoo_tools/` |
| `extensions/auto-recover.ts` | `~/.pi/agent/extensions/` |
| `skills/odoo-task-requirements/` | `~/.pi/agent/skills/` |
| `skills/odoo-verification/` | `~/.pi/agent/skills/` |
| `skills/odoo-browser-tests/` | `~/.pi/agent/skills/` |
| `skills/odoo-guideline-examples/` | `~/.pi/agent/skills/` |

```bash
cp AGENTS.md ~/src/odoo/AGENTS.md
cp extensions/*.ts ~/.pi/agent/extensions/
cp -r extensions/odoo_tools ~/.pi/agent/extensions/
cp -r skills/odoo-task-requirements skills/odoo-verification skills/odoo-browser-tests skills/odoo-guideline-examples ~/.pi/agent/skills/
bash tools/setup_odoo_checks.sh                 # outside Pi, then restart Pi
```

Copy, don't symlink: the sandbox only mounts `~/.pi` and `~/src/odoo`, so a symlink into this
repo would dangle inside it. The agent can edit both locations (read-write mounts), so after a
session run `diff -r extensions ~/.pi/agent/extensions` and `diff AGENTS.md ~/src/odoo/AGENTS.md`.

`describe_screenshot` models can be overridden with
`PI_VISION_MODELS="provider/modelId,provider/modelId"` (split on the first `/`).

## Starting an Odoo task

Use `/skill:odoo-task-requirements <request>` to start or resume the automated
workflow. Pi must expand the skill in the user prompt. The working directory,
a skill mention, a file read or a previous task alone cannot activate it.
Automatic review and recovery turns inherit the task. A plain user prompt,
including steering, turns off the workflow and leaves the saved task intact.

Odoo tools remain available on ordinary prompts. Pi can call them as
needed without Odoo shell routing, requirements tracking or
review reminders. Outside a task, `odoo_verify` checks uncommitted changes
against HEAD and records no review evidence. The shell edit guard, Kilo
recovery and screenshot tool remain global.

## Running Odoo operations

Install `odoo-tools.ts`, the complete `odoo_tools/` directory and
`require-review-gate.ts` together. Reload Pi after copying them. The tools
extension owns execution and shell routing. In an injected task,
addon operations use the review gate's pinned contract and Git base. The gate
accepts evidence only from the full verifier during a live review.

Each addon call takes `addon`, the directory of a single custom module. Database
operations derive `test_<module>` and use the workspace config and a fresh log.
Only full verification takes an explicit `database` and it must match the addon.
The model sees concise results and paths to details. Execution tools run sequentially.

| Tool | When to use | Example inputs in addition to `addon` |
|---|---|---|
| `odoo_module` | Check status, install without demo, upgrade or preview module changes | `{"action":"preview-upgrade"}` |
| `odoo_shell` | Count or read records under an actor, or commit one fixture | `{"action":"read","model":"res.partner","fields":["name"],"limit":2}` |
| `odoo_test` | Reproduce or retest a Python failure or run the addon's Hoot tests | `{"selector":"TestLoan.test_confirm","mode":"upgrade"}` |
| `odoo_verify` | Check edits or run the full suite for review | `{}` or `{"database":"test_loan"}` |
| `odoo_server` | Start a loopback browser session or stop its process | `{"action":"start"}` |
| `odoo_data` | Run an installed populate blueprint, multiply existing records or neutralize QA data | `{"action":"duplicate","model":"res.partner","factor":2}` |
| `odoo_db` | Initialize, dump with filestore, or drop the QA database after review | `{"action":"dump"}` |
| `odoo_i18n` | Activate a language, import from the addon, or export to logs | `{"action":"import","language":"vi","file":"i18n/vi.po"}` |
| `odoo_source` | Count lines or preview a scaffold or one migration in a private copy | `{"action":"upgrade_code","script":"20.0-00-search-date-filters.py"}` |
| `odoo_web` | Refresh private web config or rebuild isolated tooling | `{"action":"refresh"}` without `addon` |

For `odoo_shell`, use `user` for a non-superuser XML ID. It defaults to
`base.user_admin`. Use addon tests for workflows requiring arbitrary business
actions. For scaffolding, pass the intended unused directory. Apply selected
preview changes with Pi's edit and write tools. Stop the session's server before
testing, upgrading or dropping a database.

Pi exposes the operation schemas directly. An injected task adds a short workflow
section and routes recognized Bash launches of native commands, scripts and
checks to the dedicated tools. The hook covers common invocations and does
not provide shell isolation. Use `read` to inspect files and `git grep` to trace
callers. For migration previews, select the exact script filename from the
Community checkout's `odoo/upgrade_code/` directory.

## Automated verification

The tools extension registers `odoo_verify`. Run the setup script with Git,
npm, uv and the workspace virtualenv available. It runs the checkout's web
installer in a separate Git directory,
answers its Enterprise prompt with `n`, and installs the Pylint and docstring
dependencies there. The checks use that installation for all custom addons.
The reference checkout, its Git hooks and the addon repositories stay unchanged.
For stale config use `odoo_web` refresh. Rebuild after package changes. The default location is
`~/src/odoo/.pi-odoo-checks/current`. Set `ODOO_CHECK_TOOLS` to override the parent
directory for both setup and Pi. Older build directories stay available for rollback.

| Tool arguments | Checks |
|---|---|
| `{"addon":"custom/loan"}` | Python compilation, changed-line Ruff, Odoo Pylint plugins, scoped native lint including test imports, XML and JS syntax, Odoo ESLint and formatting |
| Add `"database":"test_loan"` | Fresh install with registry lint, applicable view, asset, demo and translation checks, then upgrade and full addon suite on the installed task database |
| Add `"visual":true` | Require a visual class and PNGs. Existing `Test...Visual` classes always run separately. |

The paths above are relative to Pi's working directory. Use an absolute path if
needed. The tool chooses a free port or accepts an HTTP `port`. It drops only the random scratch
database it creates. Keep the task database populated until the review completes.
The checker verifies installation and test execution. The `odoo-verification`
skill covers business scenarios, populated upgrades and failure diagnosis.
The `odoo-browser-tests` skill covers visual expectations for UI requirements.

Native lint cases are discovered with Odoo's test loader. Package checks apply
to the target addon and file checks to changed files. For installation checks,
`scoped_lint.py` selects the addon's declarations, including extensions of
existing models. Odoo loads dependencies to resolve inherited methods, relations,
views and bundles. Only the target's demo data is checked. The runner avoids
repository-wide scans, upstream license defaults, external website tests and
linter self-tests. Hoot test files trigger a separate browser selection with
actual assertion counts.
Each suite needs one fresh successful result with a positive count. The review
gate accepts only successful runs after its request with matching task file
contents and successful inspection calls for each screenshot. An unfinished
review requires new verification after reload. No extra evidence fields are needed.

Run the native checker integration tests after setup without a database.

```bash
PYTHONPATH="$HOME/src/odoo/odoo:$PWD/extensions/odoo_tools" ~/src/odoo/.venv/bin/python -B tests/test_odoo_checks.py
```

## Task review

For each task, `odoo-task-requirements` records acceptance checks and applicable
guidelines in `~/src/odoo/log/<task>_requirements.json`. When Pi tries to finish,
`require-review-gate` requests a fresh `odoo-review` and checks the results in the
same file. The extension uses the JSON schema shipped with the skill.

Set `addon` to the technical name of the single target module. The gate checks
addon edits, module-specific Odoo tools and the reviewed Git diff against it.
Dependencies remain available for inspection. Older version-1 files remain
readable. To bind an older file, inject the skill and add the module name to
the existing contract with `review` set to `null`.

During implementation Pi can revise assumptions and the scope map, add
requirements, checks and planning reads, and append change history. Each
accepted update protects the added requirements and checks through reload.
The original set and the expanded set must each reach 90%, with every MUST
passing. Changing an existing commitment requires a user-injected revision.

The gate freezes the plan for review. Save the review after the last full
verification and required screenshot inspections. The gate checks the saved
file, including reviews saved by allowed scripts. Code fixes need fresh checks
and a new submission, with no extra JSON fields.

Install the extension, the full requirements skill directory, and `AGENTS.md`
together. For an in-progress Markdown task, copy the contract into the JSON
example, preserve the base commit and requirement IDs, and start with
`"review": null`.

The skill, schema and review gate share one review contract. `review.guidelinesRead`
contains normalized skills-relative Markdown paths, including the skill directory
(for example `odoo-guidelines/guidelines/orm.md`), without section anchors. During
review use successful `read` tool calls; shell commands are not freshness evidence.
Reads from installed skills or the official checkout's `skills/` directory count
under the same relative path. `ODOO_SKILLS_DIR` can override that checkout directory.

If an existing review lists `requirements.schema.json` or another JSON file in
`guidelinesRead`, remove that misplaced entry from `review` only and retain the real
guideline entries. The gate reports invalid metadata separately from missing reads;
requirements, checks and the base commit stay unchanged. Repeated identical problems
without successful code edits stop automatic retries after three retries, even if
review metadata is rewritten. The task stays open and the agent reports that review
did not pass. Inject `odoo-task-requirements` again to resume review.

For its own compaction decisions, the review gate uses a simulated 262,144-token
window with a 16,384-token reserve. It compacts before a review continuation only
when measured usage exceeds 245,760 tokens. A smaller window reported by Pi lowers
the trigger to that window minus the reserve; unknown usage skips gate compaction.
This changes only the gate's budget, not the model's actual context capacity or
Pi's native compaction settings. The separate `auto-recover` policy below still applies.

Run the isolated extension lifecycle tests with Node 22.20 or later built with TypeScript stripping support.

```bash
node --test tests/*.test.mjs
```

The tests use mock timers and temporary Git repositories. They run offline without an Odoo database.

`auto-recover` resumes Kilo sessions after Pi's own retries finish.
Kilo's [gateway implementation](https://github.com/Kilo-Org/cloud/pull/8456) uses
a shared hourly quota per signed-in account. The extension handles the signed-in
quota response by retrying every 10 minutes for up to 7 attempts (70 minutes of
waits). It also uses those waits for a free model if Pi retains only Kilo's plain
429 rate-limit message. It resumes directly to save a model request. Kilo's
signed-out quota response prompts the user to sign in or wait for the reset.
Other transient Kilo errors get waits of 60, 120, and 240 seconds, with compaction
before resuming if the context is large
or its size is unknown. Invalid requests, authentication, and billing errors
stop immediately. A new run, model change, or session shutdown cancels pending
recovery. A successful Kilo response or new user prompt resets both retry counts.
Recovery runs in interactive and RPC sessions.

Install the provider with `pi install git:github.com/Kilo-Org/kilo-pi-provider`
and restart or reload Pi. The recovery extension warns at startup if Pi has no
Kilo provider registered. Use
`PI_AUTO_RECOVER=0` to disable recovery, or `PI_AUTO_RECOVER_MAX` and
`PI_AUTO_RECOVER_COOLDOWN_S` to adjust the shorter waits.

The browser skill uses the Ubuntu snap path (`/snap/chromium/current/...`), so it is
meant for the Ubuntu VPS. Your sandbox script must expose that path (bind `/snap`). Smoke test
after install: one unit-test run with N > 0, one browser test, one `describe_screenshot` call.

`odoo-guideline-examples` is generated: `python3 tools/build_guideline_examples.py` copies the code
blocks verbatim from `git show <commit>:<path>` of the Odoo checkout (`~/src/odoo/odoo`), so the
curated part is only which file and line range illustrates which guideline section. Rerun it after
re-checking the ranges when Odoo's source or its guidelines change. The `odoo-*` skills installed
in `~/.pi/agent/skills` should be refreshed from the checkout's `skills/` directory too (the
guidelines grew, and `odoo-stable-policy` is new).
