# Odoo 20 CLI coverage in Pi

Checked against [Community 530bc278](https://github.com/odoo/odoo/tree/530bc2789e2f5df794cc30f6daa50624db65e5c0/odoo/cli)
and the [Odoo 20 CLI reference](https://www.odoo.com/documentation/20.0/developer/reference/cli.html).
The checkout defines 16 commands and 14 subcommands. The tables account for
their arguments, including options that belong to the host environment or
fall outside one addon's development workflow.

Each row describes an operation. Use the [Pi call examples](../README.md#running-odoo-operations)
with the same `addon` directory throughout a task. Pi derives the technical name
and `test_<module>` from that directory. Native hyphens generally become
underscores in Pi. Brackets denote optional values and an ellipsis means one
or more. Odoo can use a leading `--addons-path=PATH,...` for discovery. Pi
sets the native `ODOO_ADDONS_PATH` to the target addon's parent directory.
Odoo adds Community automatically. This works for commands with their own
parsers, including `module` and `i18n`. Grouped tools take an action and a list
of supported options. The tool descriptions list their spelling and value syntax.

## Command arguments

| Native command | Arguments and options | Pi operation and scenario |
|---|---|---|
| `help` | none | Tool descriptions and argument schemas give inline help. Use Pi read for checkout details. |
| `server` | shared options below | Default command. Use `odoo_server` for a live browser session, `odoo_module` for lifecycle changes and `odoo_test` for test runs. |
| `start` | `--path DIR -d/--database DB` | Native quick start infers paths and can create a DB. Use `odoo_module install` then `odoo_server start` for a scoped equivalent. |
| `shell` | `--shell-file FILE --shell-interface NAME` | `odoo_shell` sends multiline Python over stdin to the native ORM shell. Both flags apply only to interactive terminals. Pass a user XML ID to test permissions. |
| `module` | `-c/--config FILE -d/--database DB -D/--data-dir DIR` | Task database on each subcommand. `odoo_module status` also checks PostgreSQL prerequisites and the target's installed version. |
| `module install` | `modules... -n/--dry-run` | `odoo_module install` for an initialized DB. On an absent DB use server init automatically. Dry runs need an existing DB. A single source addon is the target. Importable ZIPs need base_import_module and are outside this workflow. |
| `module upgrade` | `modules... -n/--dry-run --outdated` | `odoo_module upgrade` after edits. Preview the dependency impact or restrict to a newer version. Never selects all modules. |
| `module uninstall` | `modules... -n/--dry-run` | `odoo_module uninstall` exercises removal on a disposable install. Dry runs preview the task DB. Use `--disposable=false` for intentional removal from that DB. |
| `module force-demo` | none | `odoo_module force-demo` loads database-wide demo data. Defaults to a disposable install. |
| `module list` | none | `odoo_module list` checks installed and pending versions. Read the returned log for the full list. |
| `db` | `-c/--config FILE -D/--data-dir DIR --addons-path DIRS -r/--db_user USER -w/--db_password PASSWORD --pg_path DIR --db_host HOST --db_port PORT --db_sslmode MODE` | Native PostgreSQL environment and per-call addon paths. Pi derives the database name. |
| `db init` | `database --with-demo --force --language LANG --username USER --password PASSWORD --country CODE` | `odoo_db init` for an absent database with optional demo, language and company country. Keep credentials out of tool calls. No forced replacement. |
| `db dump` | `database [dump_path] --format zip/dump --no-filestore` | `odoo_db dump` creates an archive under logs, including the filestore by default. Raw pg_dump output is export only. |
| `db load` | `[database] dump_file -f/--force -n/--neutralize --move` | `odoo_db load` accepts a trusted ZIP archive from that addon's dump into an absent DB. Neutralize on restore or preserve UUID with move. URL downloads and forced replacement are excluded. |
| `db duplicate` | `source target -f/--force -n/--neutralize` | Requires another named DB, outside the task. |
| `db rename` | `source target -f/--force` | Requires another named DB, outside the task. |
| `db drop` | `database` | `odoo_db drop` removes the QA database and filestore. Keep the database through review. |
| `neutralize` | `--stdout` | Top-level command. `odoo_db neutralize` previews installed modules' SQL with `--stdout` or applies it without that flag. Check remaining integrations separately. |
| `populate` | `-b/--blueprint NAME_OR_XMLID --seed INT --scale FLOAT -j/--jobs INT_OR_auto --resume [ID] --profile` | `odoo_populate prepare` installs or upgrades the populate dependency. Use generate for new data or resume with an optional session ID. Resume reuses stored settings. Profile works for both. |
| `duplicate` | `--models MODELS --factors INTS --sep CHAR` | `odoo_populate duplicate` copies existing records. Specify models and factors explicitly because the native default factor is 10,000. The last factor repeats. Independent of the populate addon. |
| `i18n` | `-c/--config FILE -d/--database DB` | Task database on each subcommand. |
| `i18n loadlang` | `-l/--languages LANG...` | `odoo_i18n loadlang` activates one language or a list before locale QA. |
| `i18n import` | `files... -w/--overwrite -l/--language LANG` | `odoo_i18n import` loads PO or CSV files from the addon's i18n directory for one language. Overwrite only for deliberate replacement. |
| `i18n export` | `modules... -l/--languages LANG... -o/--output FILE` | `odoo_i18n export` for translation review. One output per language in logs avoids editing the source. PO, POT, CSV and TGZ are supported. |
| `cloc` | `-d/--database DB -p/--path DIR... -v/--verbose` | `odoo_source cloc` counts the addon or selected directories using repeated path arguments. Verbose lists individual files. Database mode counts unrelated customizations. |
| `scaffold` | `name [dest] -t/--template TEMPLATE` | `odoo_source scaffold` previews a new addon using the bundled default or theme template. The unused addon path supplies the name. Destination is private. |
| `upgrade_code` | `--script FILE --from VERSION --to VERSION --glob PATTERN --dry-run --addons-path DIRS` | `odoo_source upgrade_code` previews one Community script or an inclusive version range. The default upper bound is the checkout version. Paths point to private copies. |
| `deploy` | `path [url] --db DB --login USER --password PASSWORD --verify-ssl --force` | External upload and installation via base_import_module are outside local QA. |
| `genproxytoken` | `-c/--config FILE --token-length INT` | IoT proxy setup changes host configuration. |
| `obfuscate` | `--pwd PASSWORD --fields COLUMNS --exclude COLUMNS --file FILE --unobfuscate --allfields --vacuum --pertablecommit -y/--yes` | Database-wide encryption and reversal require pgcrypto. Use synthetic fixtures for addon QA. |

## Shared server parser

[Odoo's configuration parser](https://github.com/odoo/odoo/blob/530bc2789e2f5df794cc30f6daa50624db65e5c0/odoo/tools/config.py)
also backs shell, populate, duplicate, neutralize and obfuscate. A shared
parser can recognize options that an individual command never consumes.
Pass options per call. Omitted options follow Odoo defaults and the
[host environment](../README.md#host-prerequisites). Pi supplies the QA
database and addon selectors, isolates previews and returns per-run logs.

| Purpose | Native options | Handling |
|---|---|---|
| Discovery | `--version -h/--help` | Consult the checkout version and inline Pi help. |
| Workspace | `-c/--config --save -D/--data-dir --pidfile --addons-path --upgrade-path --load --unsafe-policy -P/--import-partial` | Pi sets the addon path for each call. If the environment requests a PID file, Pi isolates it per process. Data storage, policies and partial imports stay outside the tool schemas. |
| Lifecycle | `-i/--init -u/--update --reinit --with-demo --without-demo --skip-auto-install --pre-upgrade-scripts` | `odoo_module` uses the server for fresh installs, reinit or explicit server options. Select one addon. Pre-upgrade scripts must be trusted files inside it. Use `--dry-run` and `--outdated` separately via the module parser. |
| Languages | `--load-language --i18n-overwrite` | `odoo_module` accepts language codes during loading. Overwrite applies on upgrade only. |
| Tests | `--test-file --test-enable -t/--test-tags --screencasts --screenshots` | `odoo_test` selects by file, class, method, tag or scoped expressions. Test execution is automatic. Screenshots use native paths. Screencasts are off by default. Pass a directory in screencasts to set the native flag for a focused run. `odoo_verify` controls its own suite and evidence. |
| HTTP | `--http-interface -p/--http-port --gevent-port --no-http --proxy-mode --x-sendfile` | QA binds to loopback and tries the native port first, falling back to a free port if occupied. Pass a port to select it explicitly. Headless stages disable HTTP. Proxy, sendfile and gevent setup belong to the host. |
| Database scope | `-d/--database --db-filter --no-database-list` | Task database or internally managed disposable install. Live server uses exact filtering and disables listing. |
| PostgreSQL | `-r/--db_user -w/--db_password --pg_path --db_host --db_replica_host --db_port --db_replica_port --db_sslmode --db_app_name --db_maxconn --db_maxconn_gevent --db-template --db-system --unaccent` | Native PostgreSQL environment such as PGHOST, PGPORT and PGUSER. No credentials in tool calls. |
| Diagnostics | `--logfile --log-handler --log-web --log-sql --log-level` | Per-run logs. Test runs keep the loggers needed for evidence at INFO. Use debug with logger names on shell, test or server. odoo.http and odoo.sql_db reproduce the web and SQL shortcuts. |
| External logging | `--syslog --log-db --log-db-level --log-config` | QA uses the requested per-run files instead of syslog because Odoo makes them mutually exclusive. It never routes native database logging to another database. Custom logging configuration needs to retain the handlers used for verification. |
| SMTP | `--email-from --from-filter --smtp --smtp-port --smtp-ssl --smtp-user --smtp-password --smtp-ssl-certificate-filename --smtp-ssl-private-key-filename` | Host settings. Mock delivery in addon tests. |
| Development | `--dev --stop/--stop-after-init` | `odoo_server start` accepts access, qweb, xml, reload, replica and all. Avoid xml and all during translation QA. Batch runs stop automatically. Live stop targets the session's own PID. |
| Runtime | `--osv-memory-count-limit --transient-age-limit --max-cron-threads --limit-time-worker-cron --geoip-city-db/--geoip-db --geoip-country-db` | Live QA uses Odoo's default of two cron threads. Pass `--max-cron-threads=0` on `odoo_server start` to pause scheduled jobs for that session. |
| Processes | `--workers --gevent-workers --limit-memory-soft --limit-memory-soft-gevent --limit-memory-hard --limit-memory-hard-gevent --limit-time-cpu --limit-time-real --limit-time-real-cron --limit-request` | Native resource limits. Live QA uses threaded mode so Pi can stop the process it owns. Native test runs use threaded mode because Odoo warns that prefork can break tests. |

## Checkout differences worth checking on update

- The [module parser](https://github.com/odoo/odoo/blob/530bc2789e2f5df794cc30f6daa50624db65e5c0/odoo/cli/module.py)
  spells the action `force-demo`, includes `list` and supports lifecycle dry runs.
- The checkout supports `db load --move`. Its restore implementation expects
  ZIP input even though argument help also mentions pg_dump.
- The pinned server defaults to loopback, has no short `-s` for saving config,
  and has no active consumer for the documented werkzeug developer feature.
- The [populate parser](https://github.com/odoo/odoo/blob/530bc2789e2f5df794cc30f6daa50624db65e5c0/addons/populate/cli/populate.py)
  comes from an addon. Its availability in help does not establish installation
  in the current database. See the [dependency setup](../README.md#prepare-odoo_verify-before-starting-pi).
