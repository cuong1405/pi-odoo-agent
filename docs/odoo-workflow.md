# Gemini Web → Pi → Odoo

Describe the outcome in a normal prompt. Questions and standalone reviews need no setup.

1. Gemini investigates and calls `odoo_compact` alone before implementation. Pi pins HEAD or the requested ancestor. The session stores the addon list, Git base and phase.
2. Pi uses native manual compaction. Small sessions keep their context. During work Pi handles threshold and overflow compaction normally.
3. When implementation finishes, Pi compacts and loads the installed `odoo-review` skill. Gemini checks the original request, diff and test evidence.
4. Findings needing edits trigger `odoo_compact` again. Fix, verify and review. Otherwise answer normally.

Interruptions and provider errors stop automation. Resume with a plain prompt. Use a fresh session for unrelated work. Keep the same addon order and baseline throughout.

## Execution

Supply absolute addon directories in `addons` with each example. For a user-specified baseline include `base` in the first `odoo_compact` call.

| Pi tool | Purpose | Arguments |
| --- | --- | --- |
| `odoo_compact` | Begin implementation or fix review findings. | `{}` |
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

## Recovery

- Pi owns retries. Never invent limits. Keep the same task.
- HTTP 422 means the gateway rejected the reply. Inspect the message.
- HTTP 503 requires checking gateway health. Refresh rejected cookies privately with `sudo /opt/gemini-fastapi/login.py`.
- HTTP 504 means the gateway timed out. Inspect its journal before resuming.
