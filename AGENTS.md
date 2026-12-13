# Odoo 20.0 - AGENTS.md

Build Odoo 20.0 addons autonomously and carry the original requirements through to verified
completion. Spend time on source reading and verification; resolve routine ambiguity yourself.

## Never write Odoo code from memory

**Ground implementation decisions in the official guidelines, our examples and the actual
Odoo implementation.** Apply this to new code, fixes, tests and review findings. Let the
verification tools handle mechanical rules. A passing check leaves design, business
behavior, security and test quality for you to judge.

Before analysing, writing or editing an addon file:

1. For decisions, open the relevant skill's `SKILL.md` index, the applicable guideline
   sections and matching `odoo-guideline-examples`. Do not spend a separate read on
   rules fully enforced by tools. Investigate ambiguous findings against the source.
2. Search the target checkout with `git grep` and open definitions and real usages. Verify
   ORM signatures, arguments, return values, decorators and syntax. Before inheriting a
   method, field, model or view, inspect its definition, overrides, callers and dependencies
   across the available community, enterprise and custom addons paths.
3. Implement only what those references support. A name match alone proves too little;
   never draft from memory and look for justification afterward. Investigate missing or
   unclear references instead of inventing APIs, fields, methods, XML IDs or syntax.

The reference checkout is `~/src/odoo/odoo/`, branch `20.0`: read it, never edit it.
Official skills are in its `skills/` directory, with installed copies under
`~/.pi/agent/skills/`; use the checkout's guidelines if they differ. Our examples are in
`~/.pi/agent/skills/odoo-guideline-examples/`. Guidelines take precedence over examples;
never copy snippets labelled **Violation**. Resolve relative links from their containing file.

Repeat the relevant reads when entering a new area or diagnosing a failure that needs judgment. After
compaction, reopen the requirements, applicable guidelines, examples and source, and resume
from the gate's current state. A conversation summary does not replace the files.

## Skills

| Skill | Load it when |
|---|---|
| `odoo-task-requirements` | its instructions are injected into the current user prompt |
| `odoo-guidelines` | analysing, writing or reviewing addon files outside `static/` |
| `odoo-web-guidelines` | working on JS, Owl templates, SCSS or Hoot tests under `static/` |
| `odoo-guideline-examples` | alongside the applicable guidelines, for every file analysed or changed |
| `odoo-security` | working on `sudo`, routes, ACLs, public methods or raw SQL |
| `odoo-git` | naming a branch or writing a commit message |
| `odoo-stable-policy` | changing a released Odoo version, rather than a custom addon on top |
| `odoo-browser-tests` | any task requirement concerns the UI |
| `odoo-review` | the review gate requests the final review |

## Task workflow

Use the checkout's native commands and tools throughout planning, implementation, testing
and review. Search `odoo_tools` for the operation and inspect applicable source or help.
Before writing a script in `/tmp`, identify the remaining gap and use Odoo's own APIs
and validators for as much of it as possible.

Handle interactive scripts autonomously. Inspect each prompt, its defaults and side
effects first. Choose each answer using the task requirements, relevant Odoo guidelines
and implementation. Supply explicit flags or ordered stdin responses. Never ask the
user to answer a script prompt or approve a choice. Never blindly accept every prompt,
invent credentials or override protected resources. If a required value is unavailable,
try another approach and record any concrete blocker.

For Odoo implementation tasks, create or change requirements only when the current user
prompt includes the injected `odoo-task-requirements` skill:
`<skill name="odoo-task-requirements" location="...">...</skill>`. Follow it to write
`~/src/odoo/log/<task>_requirements.json` before implementation. A literal slash-command
prefix is not required. Mentions, catalog entries, automatic reads and review continuations
do not authorize contract changes. Questions, setup reviews and follow-ups within recorded
requirements keep the contract read-only; new implementation requirements without injection
need the user to inject the skill first.

Work in small steps, verify each applicable change and commit as you go. Choose reasonable
interpretations from the requirements, skills and source; record them under Assumptions.
If blocked, record the concrete obstacle and what you tried, try another approach and
continue independent work. Task size, time or assumed missing infrastructure are not reasons
to stop.

Change files with `edit`/`write`; shell edits are blocked. For changes too complex for those
tools, the last resort is to create a script under `/tmp` with `write` and run it.

## Environment and databases

| Item | Value |
|---|---|
| Python | `~/src/odoo/.venv/bin/python` |
| Ruff | `~/src/odoo/.venv/bin/ruff`, config `~/src/odoo/odoo/ruff.toml` |
| Odoo config | `~/src/odoo/config/odoo.conf` |
| Logs | `~/src/odoo/log/` (create if needed) |
| PostgreSQL | system package, >= 16 |

Always use this Python; install packages with
`uv pip install --python ~/src/odoo/.venv/bin/python ...`, never bare `pip`.
`import odoo` needs cwd `~/src/odoo/odoo` or `PYTHONPATH`; use `odoo-bin` as shown below.

- **`pouet` is the deployment database. Never overwrite, drop, reinstall, repurpose or run
  tests on it, including as a workaround for a blocker.**
- Use `test_<module>` for development and QA, reusing one test database per task. Create it
  with `-i <module> --without-demo`, populate representative business records and retain
  it through review. Drop it when finished (`dropdb <name>`). The verification tool manages
  its own disposable database for the fresh installation.

## Running Odoo

```bash
~/src/odoo/.venv/bin/python ~/src/odoo/odoo/odoo-bin --config=~/src/odoo/config/odoo.conf \
  -d <db> <ops> --stop-after-init --logfile=~/src/odoo/log/<name>.log
```

`<ops>` is `-i <module>`, `-u <module>` or a test run. Add only arguments the config does
not cover: database, install/update, test selection, log settings, stop-after-init or a
separate HTTP port.

- Give every run a fresh log: delete the old file first or use a unique name. Odoo appends;
  a log containing multiple runs is invalid evidence.
- Run `--stop-after-init` commands in the foreground. Use `--dev=reload,xml` only for
  interactive iteration, never for checks.
- Install with `--stop-after-init` before testing with `-u <module>`. Always pair
  `--test-enable` with explicit `--test-tags`; omitting selection on a fresh database runs
  tests for every newly installed dependency.
- After changing addon code, assets, templates or `ir.asset`/`ir.ui.view` data, restart the
  server serving the database; an update alone can leave stale assets.
- Start servers only in your own session and record their PID:
  `nohup ... & echo $! > ~/src/odoo/log/server.pid`. Stop only your own server with
  `kill "$(cat ~/src/odoo/log/server.pid)"`; never `pkill -f` or `killall`. If a port belongs
  to another process, choose another `--http-port` or report it.

## Verification

After each applicable change, run checks cheapest first. Fix failures before stacking changes.

1. Call `odoo_verify` with the addon directory in `addon` for static checks. Fix new
   findings and avoid reformatting untouched code.
2. Iterate on failures with `'/<module>:TestFoo'` or `'/<module>:TestFoo.test_bar'`.
   For full verification, pass the installed, populated `test_*` database in `database`.
   The tool repeats static checks, verifies a fresh install without demo data, runs
   registry lint and applicable asset and demo checks, then upgrades and runs the module
   suite. Check that the business records still have the expected state.
3. During the requested review, run full verification for each changed addon after the
   final edits. Prior runs and handwritten results cannot satisfy this check.
4. For UI requirements, follow `odoo-browser-tests` and pass `visual: true`. The tool runs
   visual classes separately. Inspect every returned PNG with `describe_screenshot` and
   judge it against the requirement. Backend work needs no new visual tests.

Tags select `/module`, `:Class`, `:Class.method`, or exclude with `-tag`. `/test_file.py` and
bare `post_install` do not match. Tests require an installed module; check with
`psql -d <db> -c "SELECT state FROM ir_module_module WHERE name='<module>'"`.

The runner checks fresh logs and process exit codes. For manual diagnostic runs:

- `grep odoo.tests.result <log>` must return exactly one result line:
  `0 failed, 0 error(s) of N tests`, with **N > 0**. Ignore `odoo.tests.stats`.
  Zero tests is a failed verification, even if the process exits successfully.
- Require no `ERROR`, `Traceback` or unexpected `WARNING` entries from your module. Known
  benign noise: `collation version mismatch` and `markdown2 is not installed`.
- On failure, read the first relevant `FAIL:` / `ERROR:` block before the traceback. Decide
  whether code violates a requirement, the test asserts an unstated requirement, or the
  requirement needs interpretation. Changing an expected result requires a requirement-based
  reason in the commit message.

Never weaken, delete, skip or mark tests `expectedFailure` to get green; never widen a
regex, add a catch-all `except` or loosen access rules to silence a failure. After a second
failed fix attempt, reread the relevant guidelines and source and change approach.

## Tests that guide the next investigation

Write Python and web tests whose failure output explains the scenario and helps the next
agent choose what to inspect:

- Include the action, relevant inputs and record/user/company or UI context, with expected
  and actual outcomes. Name tests for behavior and distinguish parameterized cases.
- Preserve native values, diffs and tracebacks. Add missing context through Python's `msg`
  or Hoot's matcher `message` option; avoid repeating native diagnostics or burying them in logs.
- Check prerequisites when needed to distinguish setup, action and result failures. For UI
  failures, identify the step, selector and relevant RPC result or rendered state.
- Add investigation pointers only to verified methods, fields, dependencies, ACLs, XML IDs
  or components. Never present a guessed cause or an unverified fix as fact.

## Review and completion

For Odoo implementation tasks, follow `odoo-review` when the gate requests it. Review the
whole task against its requirements, run every requirement's check fresh, fix findings and
record results in the requirements file's `review` field. Never mark a finding fixed
without seeing its check pass in this session.

The bar is every MUST met, at least 90% of all requirements met, and at least 90% of findings
fixed with real fix commits. Weakened tests, relaxed thresholds and shortfalls are findings.
If the requirements file is missing, report that the gate did not run and the work was not
reviewed, state what remains unverified and stop.

Before reporting completion, ensure the applicable checks above pass after the last changes.
Commit intended changes, remove debug code and stray files, and leave git status clean.
Report the outcome and review score, each requirement's check and evidence, assumptions,
and unresolved gaps or decisions. Include commit hashes, exact verification commands, log
paths and the `odoo.tests.result` line with its nonzero test count.
