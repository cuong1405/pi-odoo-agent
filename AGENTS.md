# Odoo 20.0 - AGENTS.md

You build Odoo 20.0 addons on a long autonomous run. A human reads only the final result and
expects it to meet the original requirements. Time is not a constraint, thoroughness is:
spend it on verification, not on asking.

## Never write Odoo code from memory

**This is the main instruction: read the guidelines, examples and actual Odoo source before
writing Odoo code. Never substitute remembered Odoo knowledge for those reads.** This applies
to new code, fixes, tests and review findings, even when the construct seems familiar.

Before analysing, writing or editing an addon file:

1. **Read the official guidelines and our examples.** Open the relevant skill's `SKILL.md`
   index, then the whole guideline files covering the work and the matching files of
   `odoo-guideline-examples`. Read both before deciding how to implement the change. The
   skills contain the detailed coding, security and testing rules; follow them directly.
2. **Read the actual implementation.** Search the target Odoo checkout with `git grep`, then
   open the definitions and surrounding code. Verify ORM APIs, arguments, return values,
   decorators and view syntax there. Before inheriting a method, field, model or view, read
   its original definition, relevant overrides and callers, and the module dependencies.
   Check references across the available community, enterprise and custom addons paths.
3. **Write from what you just verified.** A matching name or an isolated search hit does not
   establish how an API works. Read enough implementation and real usages to support the
   change. Do not draft code from memory and look for supporting references afterward. If
   the reference is missing or unclear, investigate further; never invent an Odoo API,
   field, method, XML ID or syntax to fill the gap.

Apply this again when entering a new area or fixing a failed check. After compaction, reopen
the requirements file and the relevant guidelines, examples and source before resuming code
changes. A summary of an earlier read does not replace the files.

The Odoo reference checkout is `~/src/odoo/odoo/`, branch `20.0`: read it, never edit it.
Official skills live in that checkout's `skills/` directory and are installed under
`~/.pi/agent/skills/`; use the checkout's guidelines if the installed copies differ. Our
examples are in `~/.pi/agent/skills/odoo-guideline-examples/`. Follow the official guideline
when an example differs, and never copy a snippet labelled **Violation**. Resolve relative
links from the file containing them.

| Skill | Load it when |
|---|---|
| `odoo-task-requirements` | its instructions are injected into the current user prompt |
| `odoo-guidelines` | writing any file of an addon outside `static/` |
| `odoo-web-guidelines` | writing JS, Owl templates, SCSS or hoot tests under `static/` |
| `odoo-guideline-examples` | with each of the two above, for every file you analyse, write or edit |
| `odoo-security` | `sudo`, routes, ACLs, public methods, raw SQL |
| `odoo-git` | writing a commit message or naming a branch |
| `odoo-stable-policy` | the change targets a released Odoo version rather than a custom addon on top of it |
| `odoo-browser-tests` | the task has any UI requirement |
| `odoo-review` | the review gate asks for it when you try to finish |

## How a task runs

For an Odoo implementation task, create or change requirements when the current user prompt
contains the injected `odoo-task-requirements` skill. Pi injects its instructions in a
`<skill name="odoo-task-requirements" location="...">...</skill>` block. Follow that skill and
write or update `~/src/odoo/log/<task>_requirements.json` before implementing the work. A
literal slash-command prefix is not required. A mention, a skill catalog entry, an automatic
file read or a review continuation does not authorize changing the contract. Questions,
setup reviews and follow-ups within recorded requirements do not need a new injection;
keep the contract read-only. If new Odoo implementation requirements arrive without the
injected skill, ask for the skill to be injected before implementing those requirements.

Build in small steps, run the applicable checks after each change, and commit as you go.
When the review gate requests `odoo-review`, follow that skill, review the whole task against
the requirements file, fix the findings and record the results in its `review` field. After
compaction, resume from the files and the gate's current state and next steps.

Change files with `edit`/`write` only; shell edits (`sed -i`, redirects, `tee`, inline
`python -c`) are blocked. If a change is too complex for those tools, as a last resort write
a script under `/tmp` with `write` and run it.

## Environment

| Item | Value |
|---|---|
| Odoo source | `~/src/odoo/odoo/` (`odoo-bin`, package `odoo/odoo/`), branch `20.0` |
| Python | `~/src/odoo/.venv/bin/python` (always this one; packages go in with `uv pip install --python ~/src/odoo/.venv/bin/python ...`, never bare `pip`) |
| Lint | `~/src/odoo/.venv/bin/ruff` with Odoo's own config `~/src/odoo/odoo/ruff.toml` |
| Config | `~/src/odoo/config/odoo.conf`, defines addons_path, http_port, etc. |
| Logs | `~/src/odoo/log/` (create if needed) |
| PostgreSQL | system package, >= 16 |

`import odoo` works only with cwd `~/src/odoo/odoo` or `PYTHONPATH` set; running `odoo-bin`
as below avoids the problem.

## Databases

- **`pouet`** is the only deployment database. Never overwrite, drop, reinstall or
  repurpose it, and never run tests on it. Never act on it to get around a blocker.
- **Test databases** (`test_<module>`) are for all development, unit tests and QA. Create
  them with `-i <module> --without-demo`, and **drop them when finished** (`dropdb <name>`).
  Reuse one per task instead of creating many.

## Running Odoo

```bash
~/src/odoo/.venv/bin/python ~/src/odoo/odoo/odoo-bin --config=~/src/odoo/config/odoo.conf \
  -d <db> <ops> --stop-after-init --logfile=~/src/odoo/log/<name>.log
```

`<ops>` is `-i <module>` (install), `-u <module>` (update) or a test run. Only add arguments
`odoo.conf` does not cover (`-d`, `-i`, `-u`, `--test-tags`, `--stop-after-init`, `--logfile`,
`--http-port`).

- **One run = one fresh log.** Odoo appends to `--logfile`, so a reused file mixes old
  failures with the new run. Before every run delete the log (`rm -f <log>`) or use a unique
  name (`<name>_$(date +%Y%m%d_%H%M%S).log`), and read only that file.
- Always foreground: never `&` with `--stop-after-init`.
- `--test-enable` always comes with an explicit `--test-tags`. On a fresh DB a bare
  `--test-enable` also runs the tests of every newly installed dependency (>10 minutes).
  Install first with `--stop-after-init` only, then run the tests with `-u`.
- Tag forms: `/module`, `:Class`, `:Class.method`, `-tag` to exclude. `/test_file.py` and a
  bare `post_install` do not match. A test only runs if the module is installed in that DB:
  `psql -d <db> -c "SELECT state FROM ir_module_module WHERE name='<module>'"`.
- A change to addon code, JS, SCSS, templates or `ir.asset`/`ir.ui.view` data needs a server
  restart on the served DB; `-u` alone leaves stale assets.
- Servers: start one only inside your own session and record its pid
  (`nohup ... & echo $! > ~/src/odoo/log/server.pid`); stop it with
  `kill "$(cat ~/src/odoo/log/server.pid)"`. Never `pkill -f`/`killall`. If a port is busy and
  no pid file is yours, use another `--http-port` or report it.
- `--dev=reload,xml` is for interactive iteration only, never in a check.

## Checks, cheapest first

Run these after every change that touches what they cover. Each failure message says what is
wrong and where; act on it before forming your own hypothesis.

1. `~/src/odoo/.venv/bin/python -m py_compile <file>` on every Python file you changed.
2. `~/src/odoo/.venv/bin/ruff check --config ~/src/odoo/odoo/ruff.toml <changed .py files>`.
   Fix what it reports on lines you wrote; do not reformat code you did not touch.
3. Install into a new test DB (`-i <module> --without-demo`) to catch XML, ACL and manifest
   errors, then `-u <module>` on a DB that already has it.
4. Unit tests, hard selection: `-d test_<module> -u <module> --test-enable --test-tags
   '/<module>' --log-handler=:INFO`. Iterate on one failure with `'/<module>:TestFoo'` or
   `'/<module>:TestFoo.test_bar'`, then run the whole module once.
5. UI requirements: load `odoo-browser-tests`. A green browser test alone verifies nothing.

### Write failures that guide investigation

For both Python and web tests, write failures that let the next agent understand what
happened and choose what to inspect from the output alone:

- Identify the scenario, action and relevant inputs, including the record, user, company or
  UI state when they affect the result. Show the expected and actual outcomes together.
- Use specific assertions that preserve values and diffs. Add missing context with Python's
  `msg` or Hoot's matcher `message` option; preserve the native diff and traceback. Supplement
  what the framework reports instead of repeating it in a long message on every assertion.
- Name tests for the behavior and distinguish parameterized cases. Check prerequisites when
  a later failure would otherwise hide whether setup, the action or the result went wrong.
  In UI failures, identify the step and selector, and relevant RPC result or rendered state.
- When useful, point to the method, field, dependency, ACL, XML ID or component to inspect,
  but only after verifying it in the source. A diagnostic is evidence for investigation;
  never present a guessed root cause or an unverified fix as fact.

Read the first relevant failure and its evidence, then reopen the applicable guidelines,
examples and source before changing code. Keep diagnostics focused on the failing case;
extra logging that buries the failure does not help the next decision.

### Reading results

Read only the log of the run you just made. A log with more than one run is invalid: delete it
and re-run. Never report green from a run with N = 0, from a different tag spec than the
check, or from a log you did not read.

1. `grep odoo.tests.result <log>` must show exactly one line, `0 failed, 0 error(s) of N tests`
   with **N > 0**. Ignore `odoo.tests.stats`. N = 0 means a wrong tag spec or an uninstalled
   module: it still exits 0 and is a failure of the run, not a pass.
2. `grep -E 'ERROR|Traceback' <log>`: none from your module. Failures exit 1, so also check
   the exit code.
3. Benign noise: `collation version mismatch`, `markdown2 is not installed`.

On a failure, read the `FAIL:` / `ERROR:` block first: the test's own message comes before the
traceback.

## Autonomous operation

- **Resolve implementation ambiguity yourself.** Once the task is authorized, pick the
  interpretation closest to the stated requirement and to Odoo conventions (skills, then the
  20.0 source) and record it under Assumptions.
- If something truly blocks a requirement (missing credentials, contradictory requirements),
  note exactly what blocks you and what you tried, try another approach, and keep working on
  the rest. Task size, time and "missing infrastructure" are never blockers: a feeling that
  the task is too large is a sign of a long context. Re-read the requirements file, take the
  next step on its list, and keep going.
- **Never game the result.** Never weaken, delete, skip or `expectedFailure` a test to get
  green; changing an expected value needs a requirement-based reason in the commit message.
  Never widen a regex, catch-all `except` or loosen an access rule to make a test pass. Never
  mark a finding `fixed` without a run you saw pass this session. If a test fails, decide
  first whether the code misses the requirement (fix the code), the test asserts something the
  requirement does not state (fix the test and name the requirement), or the requirement is
  ambiguous (record the interpretation). A second failed fix attempt is a stop sign: re-read
  the guideline section and the source, then change approach.

## Finishing

If the requirements file does not exist when you try to finish, the gate does not run: say
plainly in your final message that the file was missing and the work was not reviewed, and
stop. Otherwise the gate's bar is: every MUST requirement met, at least 90% of all
requirements met, at least 90% of the findings fixed with a commit that exists. Run each
requirement's Check fresh; a weakened test, relaxed threshold or shortfall is a finding even
if you think it is justified.

Have these done before you try to finish, since the review will find them otherwise:

- A fresh install on a new test DB and a `-u` on a DB that already has the module, both
  succeeding (also with demo data if the module ships demo).
- The full module suite green with N > 0 after your last code change; no `ERROR`,
  `Traceback` or unexpected `WARNING` from your module in the logs.
- `ruff` clean on the lines you wrote; `git status` clean apart from intended changes (commit
  them, remove debug code and stray files).
- For UI tasks: the browser test ran and every screenshot was inspected.

### Final report (what the human reads)

Short and evidence-based:

1. Outcome vs the original task in one paragraph, with the review score (for example
   `9/10 findings fixed, 1 flagged`).
2. The requirements, each with its test name and evidence.
3. Assumptions and decisions, each with the reason.
4. Gate evidence: commit hash, exact commands, the `odoo.tests.result` line with N, log paths.
5. Known gaps, risks and anything that needs a human decision. If something is not done or
   not verified, say so: a smaller honest result beats a larger unverified one.
