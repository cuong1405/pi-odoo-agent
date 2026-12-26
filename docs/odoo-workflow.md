# Gemini Web → Pi → Odoo

## Assignment

1. Start Gemini Auto. Use `/skill:odoo-task-requirements` once to plan.
2. Pi pins the contract, assigns one ID and supplies its checks. Gemini requests calls. Pi executes.
3. Finish each assignment with one JSON answer. Pi checks evidence before advancing.
4. Review all IDs independently. Run `odoo_verify`. Reject every unsupported verdict.

## Execution

```json
{"calls":[{"name":"read","arguments":{"path":"/home/ubuntu/src/odoo/AGENTS.md"}}]}
```

Wait for Pi. Read large files in ranges. Always supply absolute addon directories in contract order. Add `addons` to each argument example.

| Pi tool | Purpose | Arguments |
| --- | --- | --- |
| `odoo_migration` | `prepare` with fixture code, `upgrade`, then `check` with assertions. | `{"action":"check","code":"assert env.company.active"}` |
| `odoo_module` | Inspect `status` or `list`, then `install` or `upgrade`. Preview install, upgrade or uninstall with `--dry-run`. | `{"action":"upgrade","args":["--dry-run"]}` |
| `odoo_shell` | Execute multiline Python with the full ORM, reproduce workflows or prepare fixtures. | `{"user":"base.user_admin","code":"print(env.user.company_id.name)"}` |
| `odoo_test` | Run one Python class, its methods or a focused HOOT selection. Use `run`, `install` (`-i`) or `upgrade` (`-u`). | `{"selector":":TestLoan","mode":"upgrade"}` |
| `odoo_verify` | Run final checks during each requested review. | `{}` |
| `odoo_server` | Start a loopback session for manual QA and stop it after diagnosis. | `{"action":"start","args":["--dev=qweb","--dev=access"]}` |
| `odoo_populate` | Generate synthetic records, resume a session or duplicate model records. | `{"action":"generate","args":["--blueprint=base.fake_partners","--seed=42","--scale=0.1","--jobs=2"]}` |
| `odoo_db` | Initialize a QA database, dump, load, inspect or apply neutralization SQL, or drop after review. | `{"action":"neutralize","args":["--stdout"]}` |
| `odoo_i18n` | Activate languages with `loadlang`, import translations, or export addon terms to logs. | `{"action":"export","args":["--language=vi","--language=fr"]}` |
| `odoo_source` | Check edits, lint or format Python, scaffold, count lines, preview migrations, lint JS or preview JS formatting. | `{"action":"upgrade_code","args":["--from=19.0","--to=20.0"]}` |

## Proof

- `focused-test` requires successful `odoo_test`.
- `pinned-upgrade` requires successful `odoo_migration` prepare → upgrade → check. Use Python assert statements in check. Print comparisons.
- Recheck changed code. Reload clears execution evidence. Independent review always starts with empty evidence.
- Same version proves a module update. Fixtures prove only the simulated state. Never claim a historical install.
- The gate checks execution and code identity. Reviewers must still inspect assertions and actual results.

```json
{"answer":"Handoff: Verified the action count and unchanged employee IDs."}
```

```json
{"answer":"Blocked: odoo_migration prepare failed with a missing dependency."}
```

## Recovery

- Pi owns retries. Never invent limits. Keep the same task.
- HTTP 422 means the gateway rejected the reply. Inspect the message.
- HTTP 503 requires checking gateway health. Refresh rejected cookies privately with `sudo /opt/gemini-fastapi/login.py`.
- HTTP 504 means the gateway timed out. Inspect its journal before resuming.
- Host revision during implementation: preserve the old contract as `<file>.previous`. Keep base, task, addons, IDs and history. Reset review. Run `/reload` then `/resume-contract <first 16 hex digits of revised file SHA-256>`. Pi reopens changed and pending IDs. Never edit session files.
