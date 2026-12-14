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

Both Odoo tools remain available on ordinary prompts. Pi can call them as
needed without automatic indexing, script checks, requirements tracking or
review reminders. Outside a task, `odoo_verify` checks uncommitted changes
against HEAD and records no review evidence. The shell edit guard, Kilo
recovery and screenshot tool remain global.

## Finding Odoo tools

Install `extensions/odoo_tools/task-scope.ts` with both TypeScript extensions
and `extensions/odoo_tools/cli_help.py` alongside it for discovery.
Each can run independently. For an injected task, `odoo-tools.ts` indexes the
reference checkout before the first model request. Pi lists the Odoo tools
alongside its built-ins and adds their task rules to the system prompt.
Use `odoo_tools` to find Odoo commands and framework APIs,
`read` to inspect files and `git grep` to trace callers across addon repositories.
The inventory stays out of session messages. Later calls reuse it until Git HEAD
changes. Use `refresh: true` for local changes to tracked files.

Before custom scripting, search `odoo_tools` with a nonempty `query` for the
operation. A completed search with zero matches counts. Startup indexing,
category listings and failed searches do not. Use an applicable native tool
when available and reuse Odoo APIs for work that still needs a script.

In an Odoo task, the extension checks temporary script writes, edits and common
shell invocations, including inline Python and heredocs. One search covers the
current task prompt and its automatic review retries. A new skill invocation,
session reload, tree switch or newly indexed checkout revision requires a fresh
search. Native Odoo commands, addon edits and ordinary file reads stay available.
The hook checks that a search ran. Pi judges which results fit the task.

Pi chooses interactive answers from the requirements, guidelines and source.
It supplies flags or stdin itself. Discovery grants no permission to change
protected databases or run unrelated administrative scripts.

Start with `odoo_tools {}` to browse or search directly. The extension uses
Odoo's `help` registry and requests `--help` from registered Community commands
in one Python process. It walks nested parsers and indexes shared server
flags once under `server`. Use a trusted checkout because this runs CLI help
handlers. The extension reads standalone scripts as text without executing them.

| Call to `odoo_tools` | Result |
|---|---|
| `{}` | Checkout revision, counts, CLI commands, subcommands and script names |
| `{"kind":"script","query":"icon fonts material symbols"}` | Find a script by its purpose, even when the name omits some terms |
| `{"path":"addons/web/tooling","kind":"shell"}` | Shell scripts and hooks throughout this directory |
| `{"kind":"cli","query":"test tags run single test class method"}` | Ranked partial matches including the native test selector and its syntax |
| `{"command":"module"}` | The command, all subcommands and their options |
| `{"command":"module upgrade","query":"newer version"}` | Narrow to an option by its description |
| `{"path":"addons/mail","kind":"python","source":true,"query":"notification resend"}` | Search file contents recursively within one addon |
| `{"kind":"python","query":"def convert_xml_import","source":true}` | Python files containing both literal terms |

Queries match case-insensitive literal substrings in paths, names, CLI help
and script contents. Each script search combines the path with terms found
in the same block of text between blank lines. This keeps unrelated words
in large files from hiding useful results. Use `source: true` to match terms
anywhere in one file. If no result contains every term, Pi sees partial matches
ordered by how many distinct terms matched. Each partial result lists those
terms. Set `partial: false` to require every term. Filters always apply.

The `script` filter groups shell scripts, hooks, Python entry point candidates,
upgrade scripts and npm scripts. Results retain their individual kinds.
`python` includes every tracked `.py` file. Counts overlap. Use `source: true`
for a contents-only search across indexed files, including framework helpers.
Use `path` relative to Community to narrow any search. Search custom addons
in their own repository. Results use `limit` and `offset`, with 15 entries by
default and at most 50 entries or 12 KiB per page.

## Automated verification

The review gate registers `odoo_verify`. Copy its Python helpers alongside the
extension. Run the setup script with Git, npm, uv and the workspace virtualenv
available. It runs the checkout's web installer in a separate Git directory,
answers its Enterprise prompt with `n`, and installs the Pylint and docstring
dependencies there. The checks use that installation for all custom addons.
The reference checkout, its Git hooks and the addon repositories stay unchanged.
Rerun setup after web tooling changes. The default location is
`~/src/odoo/.pi-odoo-checks/current`. Set `ODOO_CHECK_TOOLS` to override the parent
directory for both setup and Pi. Older build directories stay available for rollback.

| Tool arguments | Checks |
|---|---|
| `{"addon":"custom/loan"}` | Python compilation, changed-line Ruff, Odoo Pylint plugins, scoped native lint including test imports, XML and JS syntax, Odoo ESLint and formatting |
| Add `"database":"test_loan"` | Fresh install with registry lint, applicable view, asset, demo and translation checks, then upgrade and full addon suite on the installed task database |
| Add `"visual":true` | Require a visual class and PNGs. Existing `Test...Visual` classes always run separately. |

The paths above are relative to Pi's working directory. Use an absolute path if
needed. The tool accepts an optional HTTP `port`. It drops only the random scratch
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

Pi saves the file path and a digest of the planning fields in the session. It
previews requirements edits in memory. To revise a contract, inject the skill
again and save the complete revision with `review` set to `null`. The gate
accepts only review edits during review. Save the review after the last full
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

Run the isolated extension lifecycle tests with Node 22.20 or later:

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
