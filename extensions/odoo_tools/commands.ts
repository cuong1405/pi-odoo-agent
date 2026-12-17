/** Pi passes argv directly. Only odoo_shell accepts Python, via Odoo's stdin. */
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { REVIEW_CONTEXT, type ReviewRequest, git, addonRoot, verificationScope } from "./scope.ts";

const addons = Type.Array(Type.String(), {
  description: "One or more canonical absolute module directories in one Git repository. QA uses test_<first module> from the contract (otherwise this list). Focused calls may select a subset. Use one path for file, import or pre-upgrade scripts.",
});
const strings = (description: string) => Type.Optional(Type.Array(Type.String(), { description }));
const option = (description: string) => Type.Optional(Type.String({ description }));
const flag = (description: string) => Type.Optional(Type.Boolean({ description }));
const port = Type.Optional(Type.Integer({ description: "HTTP port. Omit to try the configured port, then a free port." }));
const debug = strings("Loggers to enable at DEBUG level, e.g. odoo.http or odoo.sql_db.");
const logHandler = strings("Native LOGGER:LEVEL rules, e.g. odoo.http:DEBUG. Omit to inherit logging rules.");
const logLevel = Type.Optional(StringEnum([
  "info", "debug_rpc", "warn", "test", "critical", "runbot",
  "debug_sql", "error", "debug", "debug_rpc_answer", "notset",
], { description: "Native Odoo log level for the run. Omit to inherit." }));
const screenshots = option("Screenshot directory for this run. Omit to inherit the configured Odoo path.");
const limitTimeReal = Type.Optional(Type.Integer({ description: "Wall-clock limit in seconds. Zero disables this limit. Omit to inherit." }));
const sampling = { type: "json_schema", strict: "prefer" } as const;
const helper = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

const actions: Record<string, Record<string, string>> = JSON.parse(readFileSync(helper("actions.json"), "utf8"));
const baseActions = new Set(Object.keys(actions.odoo_source).filter(name => /^(lint-|format-|check-diff$|python-lint-diff$)/.test(name)));

type ArgumentField = TSchema & {
  type?: string;
  description?: string;
  items?: ArgumentField;
  enum?: readonly string[];
};

function optionName(key: string) {
  return key === "port" ? "--http-port" : "--" + key.replaceAll("_", "-");
}

function parameters(name: string, fields: Record<string, ArgumentField>) {
  const spec = actions[name];
  if (!spec) return Type.Object({ addons, ...fields }, { additionalProperties: false });
  const usage = Object.entries(spec).map(([action, rule]) => {
    const args = rule.split(" ").filter(Boolean).map(field => {
      const variants = field.replace(/^\?/, "").split("|").map(key => {
        const flag = optionName(key);
        const schema = fields[key];
        const suffix = schema.type === "boolean" ? "" : "=VALUE";
        return flag + suffix + (schema.type === "array" ? " (repeatable)" : "");
      });
      const label = variants.join(" or ");
      return field.startsWith("?") ? "[" + label + "]" : label;
    });
    return [action, ...args].join(" ");
  });
  const action = StringEnum(Object.keys(spec), { description: "Choose one action. See args for its options." });
  const args = Type.Optional(Type.Array(Type.String(), {
    description: "Options for the selected action. Use one string per --flag or --name=value. " +
      "Use --flag=false for an explicit false. Repeat an option for multiple values. Omit args or use [] when there are no options.\n" +
      usage.join("\n") + "\n\n" +
      Object.entries(fields).map(([key, field]) => optionName(key) + " " + field.description).join("\n"),
  }));
  return Type.Object({ addons, action, args }, { additionalProperties: false });
}

function parseActionArgs(args: readonly string[], fields: Record<string, ArgumentField>): Options {
  const input: Options = {};
  for (const arg of args) {
    const match = /^--([a-z][a-z0-9-]*)(?:=([\s\S]*))?$/.exec(arg);
    if (!match) throw new Error(`Use --flag or --name=value for option ${JSON.stringify(arg)}.`);
    const [, flag, value] = match;
    const key = flag === "http-port" ? "port" : flag.replaceAll("-", "_");
    if (!Object.hasOwn(fields, key)) throw new Error(`Unknown option --${flag}.`);
    const field = fields[key];
    const isList = field.type === "array";
    const item = field.items ?? field;
    if (!isList && Object.hasOwn(input, key)) throw new Error(`Pass --${flag} once.`);
    let parsed: string | boolean | number;
    if (item.type === "boolean") {
      if (value !== undefined && value !== "true" && value !== "false") throw new Error(`Use --${flag} or --${flag}=false.`);
      parsed = value !== "false";
    } else {
      if (!value?.length) throw new Error(`Supply a value with --${flag}=VALUE.`);
      if (item.type === "number" || item.type === "integer") {
        const numeric = item.type === "integer" ? /^[+-]?\d+$/ : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
        parsed = Number(value);
        if (!numeric.test(value) || !Number.isFinite(parsed) || (item.type === "integer" && !Number.isSafeInteger(parsed))) {
          throw new Error(`Invalid numeric value for --${flag}.`);
        }
      } else {
        if (item.enum && !item.enum.includes(value)) throw new Error(`Use one of ${item.enum.join(", ")} for --${flag}.`);
        parsed = value;
      }
    }
    if (isList) {
      const values = (input[key] ??= []) as (string | number | boolean)[];
      values.push(parsed);
    } else {
      input[key] = parsed;
    }
  }
  return input;
}

type Options = Record<string, unknown>;

// Pi checks types and removes optional nulls before execute. Check field
// presence here so false and zero keep their meaning for the selected action.
function validateAction(name: string, input: Options) {
  const action = String(input.action);
  const rule = actions[name][action];
  if (typeof rule !== "string") throw new Error(`Unknown ${name} action: ${action}.`);
  const fields = rule.split(" ").filter(Boolean);
  const allowed = fields.flatMap(field => field.replace(/^\?/, "").split("|"));
  const extra = Object.keys(input).filter(key => key !== "action" && !allowed.includes(key));
  if (extra.length) throw new Error(`${name} ${action}: omit ${extra.join(", ")}.`);
  for (const field of fields) {
    if (field.startsWith("?")) continue;
    const choices = field.split("|");
    if (choices.filter(key => Object.hasOwn(input, key)).length !== 1) {
      throw new Error(`${name} ${action} requires ${choices.length > 1 ? "exactly one of " : ""}${choices.join(" or ")}.`);
    }
  }
}

function validateTest(input: Options) {
  if ("visual" in input && input.mode !== "suite") throw new Error("Use visual only with mode=suite.");
  if (["registry", "suite"].includes(String(input.mode)) &&
      ["tag", "selector", "file", "test_tags"].some(key => key in input)) {
    throw new Error("Registry and suite modes run without test filters.");
  }
  if (input.mode === "standalone") {
    if (Object.keys(input).some(key => key !== "mode" && key !== "tag")) {
      throw new Error("Standalone tests accept only mode and an optional tag.");
    }
    return;
  }
  if (typeof input.file === "string" && !/^tests\/(?:\w+\/)*\w+\.py$/.test(input.file)) {
    throw new Error("Choose a Python file under tests/.");
  }
  const filters = ["file", "test_tags", "selector", "tag"].filter(key => key in input);
  if (filters.length > 1 && ("file" in input || "test_tags" in input)) {
    throw new Error("Choose file, test_tags, or a Python selector with an optional tag.");
  }
  if ("tag" in input && (input.selector === "hoot" || !/^(?:\*|\w+)$/.test(String(input.tag)))) {
    throw new Error("Use tag only for Python tests. Pass one word or *.");
  }
}

// Keep Odoo-specific syntax local. The provider only needs the field types
// and usage instructions. Validate each element of repeatable options.
const locale = /^[a-z]{2,3}([_@][A-Za-z0-9]+)*$/;
const version = /^\d+(\.\d+)*$/;
const syntax: Record<string, RegExp> = {
  log_handler: /^(?:[A-Za-z_]\w*(?:\.\w*)*)?:(?:NOTSET|DEBUG|INFO|WARNING|WARN|ERROR|CRITICAL|FATAL)$/i,
  debug: /^[a-zA-Z_]\w*(?:\.\w+)*$/,
  user: /^[a-z_][a-z0-9_]*\.[a-zA-Z0-9_.-]+$/,
  language: locale,
  load_language: locale,
  country: /^[A-Z]{2}$/,
  archive: /\.zip$/,
  selector: /^[A-Za-z_]\w*(\.test\w*)?$/,
  tag: /\S/,
  test_tags: /^[+-]?(?:\*|\w*)(?:\/\w+)?(?::\w*)?(?:\.\w*)?(?:\[[^\[\]\\\r\n]+\])?$/,
  models: /^[a-z][a-z0-9_.]*$/,
  blueprint: /\S/,
  sep: /^[\s\S]$/u,
  script: /^[A-Za-z0-9_.-]+\.py$/,
  from: version,
  to: version,
};

function validateFields(name: string, params: Options) {
  for (const [key, value] of Object.entries(params)) {
    const values = Array.isArray(value) ? value : [value];
    if (!values.length || values.includes("")) {
      throw new Error(`Supply a nonempty ${key} or omit it if optional.`);
    }
    const pattern = syntax[key];
    if (pattern && values.some(item => !pattern.test(item))) throw new Error(`Invalid ${name} ${key}.`);
  }
  if (typeof params.port === "number" && (params.port < 1 || params.port > 65535)) {
    throw new Error("Choose an HTTP port between 1 and 65535.");
  }
}

function validatePopulate(input: Options) {
  const { scale, session, models, factors, jobs } = input;
  if (typeof scale === "number" && scale <= 0) throw new Error("Use a positive scale.");
  if (typeof session === "number" && session < 1) throw new Error("Use a positive session ID.");
  if (Array.isArray(factors) && Array.isArray(models)) {
    if (factors.some(n => n < 1)) throw new Error("Use positive copy counts.");
    if (factors.length > models.length) throw new Error("Supply at most one factor per model. The last factor repeats.");
  }
  if (jobs !== undefined && jobs !== "auto") {
    if (!/^[1-9]\d*$/.test(String(jobs)) || !Number.isSafeInteger(Number(jobs))) {
      throw new Error("Use a positive worker count or auto.");
    }
    input.jobs = Number(jobs);
  }
}

function validateTranslations(input: Options) {
  const { file, language } = input;
  if (input.format === "csv" && (!Array.isArray(language) || language.includes("pot"))) {
    throw new Error("CSV export needs a language for each catalog.");
  }
  if (input.action === "import") {
    if (!Array.isArray(file) || file.some(item => !/^i18n\/[A-Za-z0-9_@.-]+\.(po|csv)$/.test(item))) {
      throw new Error("Choose PO or CSV files under i18n/.");
    }
    if (!Array.isArray(language) || language.length !== 1) throw new Error("Import requires exactly one language.");
    input.language = language[0];
  }
}

export function operationInput(name: string, params: Options) {
  const { addons, ...input } = params;
  if (actions[name]) validateAction(name, input);
  if (typeof input.limit_time_real === "number" && input.limit_time_real < 0) {
    throw new Error("Use a nonnegative limit_time_real.");
  }
  if ("database" in input && !/^test_[a-z_][a-z0-9_]{0,57}$/.test(String(input.database))) {
    throw new Error("Expected database name test_<module>.");
  }
  validateFields(name, params);
  switch (name) {
    case "odoo_verify":
      if (!input.database) throw new Error("Pass database for review verification.");
      break;
    case "odoo_server":
      if (typeof input.max_cron_threads === "number" && input.max_cron_threads < 0) {
        throw new Error("Use zero or more cron threads.");
      }
      break;
    case "odoo_shell":
      if (typeof input.code !== "string" || !input.code.trim() || input.code.includes("\0") || [...input.code].length > 32000) {
        throw new Error("Supply nonempty Python code up to 32000 characters.");
      }
      break;
    case "odoo_test":
      validateTest(input);
      break;
    case "odoo_module":
      if (input.dry_run || input.outdated) {
        const extra = Object.keys(input).filter(key => !["action", "dry_run", "outdated"].includes(key));
        if (extra.length) throw new Error(`Omit ${extra.join(", ")} with dry_run or outdated.`);
      }
      if (Array.isArray(input.pre_upgrade_scripts) && input.pre_upgrade_scripts.some(file =>
        path.isAbsolute(file) || file.split("/").includes("..") || file.includes(",") || !file.endsWith(".py"))) {
        throw new Error("Pass addon-relative Python files in pre_upgrade_scripts.");
      }
      break;
    case "odoo_source":
      if ("to" in input && !("from" in input)) throw new Error("Supply from when using to.");
      if (typeof input.glob === "string" && (path.isAbsolute(input.glob) ||
          input.glob.split("/").includes("..") || !/[^./]/.test(input.glob))) {
        throw new Error("Choose a glob within the addon.");
      }
      break;
    case "odoo_db":
      if (input.format === "dump" && input.no_filestore) throw new Error("Only ZIP dumps accept no_filestore=true.");
      break;
    case "odoo_i18n":
      validateTranslations(input);
      break;
    case "odoo_populate":
      validatePopulate(input);
      break;
  }
  return input;
}

function failure(message: string) {
  const lines = message.trim().split("\n");
  // Keep the stage/log pointer and the actual exception, even for a deep traceback.
  return message.length <= 1100 ? message.trim() : lines[0].slice(0, 300) + "\n…\n" + message.trim().slice(-750);
}

export function registerCommands(pi: ExtensionAPI, active: () => boolean, checkout: string, logs: string) {
  const workspace = path.dirname(checkout);
  const python = path.join(workspace, ".venv/bin/python");
  const config = path.join(workspace, "config", "odoo.conf");

  function resolveDirectory(value: string, cwd: string) {
    return path.resolve(cwd, value.replace(/^@/, "").replace(/^~\//, os.homedir() + "/"));
  }

  function launch() {
    try {
      if (!statSync(config).isFile()) throw new Error("Expected a file.");
      accessSync(config, constants.R_OK);
    } catch {
      throw new Error(`Expected a readable Odoo configuration at ${config}.`);
    }
    // Odoo loads ODOO_RC during import. Keep discovery from that file for
    // both the Python helpers and the Odoo commands they launch.
    return ["-u", "ODOO_ADDONS_PATH", "PYTHONPATH=" + checkout, "ODOO_RC=" + config, python, "-B"];
  }

  function target(paths: string[], cwd: string, scaffold = false) {
    const root = addonRoot(paths, checkout);
    for (const dir of paths) {
      if (scaffold ? existsSync(dir) : !existsSync(path.join(dir, "__manifest__.py"))) {
        throw new Error(scaffold ? "Choose an unused custom addon path." : "Expected a custom addon directory with __manifest__.py.");
      }
    }
    const request: ReviewRequest = {};
    if (active()) pi.events.emit(REVIEW_CONTEXT, request);
    if (active() && !request.resolve) throw new Error("Odoo task requires the matching review gate. Install both extensions and /reload.");
    const review = request.resolve?.(paths, cwd);
    const base = review?.base ?? git(root, ["rev-parse", "HEAD"])?.trim();
    if (!base || git(root, ["merge-base", "--is-ancestor", base, "HEAD"]) === undefined) {
      throw new Error("Addon repository must contain the task base or a valid HEAD.");
    }
    const module = paths.map(dir => path.basename(dir)).join(",");
    const database = "test_" + path.basename((review?.addons ?? paths)[0]);
    return { module, database, root, base, review };
  }

  async function run(args: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = await pi.exec("env", args, { cwd: checkout, signal, maxBuffer: 1024 * 1024 });
    signal?.throwIfAborted();
    if (result.code || result.killed || result.truncated || !result.stdout.trim()) {
      throw new Error(failure(result.stderr || result.stdout || "Odoo operation ended without output."));
    }
    return result.stdout.trim();
  }

  pi.registerTool({
    name: "odoo_verify",
    label: "Verify Odoo addon",
    promptSnippet: "Final verification during managed review only",
    promptGuidelines: ["After the gate requests review, follow odoo-review and fix findings before running odoo_verify."],
    exposure: "direct",
    description: "Stop odoo_server. Pass all contract addons in order and database=test_<module> for static checks, fresh install, scoped lint, populated upgrade and addon tests. For UI requirements set visual=true. Inspect each returned screenshot with describe_screenshot.",
    executionMode: "sequential",
    constrainedSampling: sampling,
    parameters: Type.Object({
      addons,
      database: Type.String({ description: "Installed test_<module> database." }),
      port,
      screenshots,
      screencasts: option("Recording directory for full verification. Omit to inherit."),
      log_handler: logHandler,
      log_level: logLevel,
      limit_time_real: limitTimeReal,
      visual: flag("Require UI screenshots in a full run."),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, onUpdate, ctx) {
      operationInput("odoo_verify", params);
      const { module, database, root, base, review } = target(params.addons, ctx.cwd);
      if (!review?.reviewing) throw new Error("odoo_verify is reserved for the review gate. During implementation, choose the Odoo tools appropriate for the required checks.");
      if (!review.reviewSkillRead) throw new Error("Read odoo-review/SKILL.md and review the diff before running odoo_verify.");
      if (JSON.stringify(params.addons) !== JSON.stringify(review.addons)) {
        throw new Error("Full verification requires all contract addons in order.");
      }
      if (params.database !== database) throw new Error("Expected test_* database " + database);
      const roots = review.roots;
      roots.add(root);
      const before = verificationScope(roots, base);
      if (!params.addons.some(dir => before.addons.has(dir))) throw new Error("No changed addon at " + params.addons.join(", "));
      const argv = [...launch(), helper("check_addon.py"), ...params.addons, "--base", base];
      if (servers.has(database)) throw new Error("Stop odoo_server before verification.");
      review.invalidate();
      argv.push("--database", database, "--logs", logs);
      if (params.port) argv.push("--port", String(params.port));
      if (params.visual) argv.push("--visual");
      if (params.limit_time_real !== undefined) argv.push(`--limit-time-real=${params.limit_time_real}`);
      for (const field of ["screenshots", "screencasts"] as const) {
        if (params[field]) argv.push(`--${field}=${resolveDirectory(params[field], ctx.cwd)}`);
      }
      for (const handler of params.log_handler ?? []) argv.push(`--log-handler=${handler}`);
      if (params.log_level) argv.push(`--log-level=${params.log_level}`);
      onUpdate?.(text("Checking " + module));
      try {
        const report = JSON.parse(await run(argv, signal)) as {
          module: string; checks: string[]; screenshots: string[]; log?: string;
        };
        if (report.module !== module || !report.checks?.length || !Array.isArray(report.screenshots) ||
            !report.log || (params.visual && !report.screenshots.length)) {
          throw new Error("Incomplete verification result for " + module);
        }
        if (before.digest !== verificationScope(roots, base).digest) throw new Error("Files changed during verification. Rerun.");
        review.record(before.digest, { screenshots: report.screenshots });
        const summary = report.checks.join(", ");
        return text([module + " " + summary, report.log, ...report.screenshots].filter(Boolean).join("\n"));
      } catch (error) {
        signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        review.record(before.digest, { reason });
        throw new Error("Verification failed for " + module + "\n" + reason);
      }
    },
  });

  const servers = new Map<string, ChildProcess>();
  const stop = async (child: ChildProcess) => {
    if (!child.pid || child.killed || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timeout);
  };
  pi.on("session_shutdown", async () => { await Promise.all([...servers.values()].map(stop)); });

  async function start(database: string, args: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const child = spawn("env", args, { cwd: checkout, stdio: ["ignore", "pipe", "pipe"] });
    servers.set(database, child);
    let error = "";
    child.stderr.on("data", chunk => { error = (error + chunk).slice(-1000); });
    const abort = () => { void stop(child); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", () => {
          servers.delete(database);
          reject(new Error(error || "Server stopped before startup."));
        });
        createInterface({ input: child.stdout }).once("line", resolve);
      });
      const { port, log } = JSON.parse(line) as { port: number; log: string };
      const url = "http://127.0.0.1:" + port;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        await delay(300, undefined, { signal });
        const response = await fetch(url + "/web/health", { signal: AbortSignal.timeout(1500), redirect: "error" }).catch(() => undefined);
        if (response?.ok && (await response.json() as { status: string }).status === "pass") {
          return database + " " + url + " PID " + child.pid + "\n" + log;
        }
      }
      throw new Error("Server startup failed (" + log + ") " + error);
    } catch (error) {
      await stop(child);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  function operation(name: string, label: string, scenario: string, description: string,
                     options: Record<string, ArgumentField>) {
    pi.registerTool({
      name, label, promptSnippet: label, promptGuidelines: [`Use ${name} ${scenario}`],
      description, exposure: "direct", executionMode: "sequential",
      constrainedSampling: sampling,
      parameters: parameters(name, options),
      async execute(_id, params, signal, _update, ctx) {
        const { addons: value, action: selectedAction, args: actionArgs } = params as { addons: string[]; action?: string; args?: string[] };
        const payload = actions[name]
          ? { addons: value, action: selectedAction, ...parseActionArgs(actionArgs ?? [], options) }
          : params;
        const input = operationInput(name, payload);
        const action = String(input.action);
        const source = name === "odoo_source";
        const { database, review, base } = target(value, ctx.cwd, source && action === "scaffold");
        if (value.length > 1 && (input.file || input.pre_upgrade_scripts)) {
          throw new Error("Choose one addon for addon-relative files or pre-upgrade scripts.");
        }
        const selection = JSON.stringify({ addons: value, database });
        if ((source && baseActions.has(action)) || (name === "odoo_test" && input.mode === "registry")) input.base = base;
        if (name === "odoo_test") {
          for (const field of ["screenshots", "screencasts"]) {
            const value = input[field];
            if (typeof value === "string") input[field] = resolveDirectory(value, ctx.cwd);
          }
        }
        const server = servers.get(database);
        if (name === "odoo_server") {
          if (action === "stop") {
            if (!server) throw new Error("No server owned by this session for " + database);
            await stop(server);
            return text(database + " stopped");
          }
          if (action !== "start") throw new Error("Unknown server action.");
          if (server) throw new Error("Stop this session's server first.");
          const args = [...launch(), helper("operations.py"), name, selection, logs, JSON.stringify(input)];
          review?.invalidate();
          return text(await start(database, args, signal));
        }
        if (server && !source && name !== "odoo_i18n") throw new Error("Stop odoo_server first.");
        const args = [...launch(), helper("operations.py"), name, selection, logs, JSON.stringify(input)];
        const disposable = name === "odoo_module" && ["uninstall", "force-demo"].includes(action) &&
          input.disposable !== false && !input.dry_run;
        if (name === "odoo_shell" || name === "odoo_populate" ||
            (name === "odoo_i18n" && action !== "export") ||
            (name === "odoo_module" && !disposable && !input.dry_run && !["status", "list"].includes(action)) ||
            (name === "odoo_test" && ["install", "upgrade", "suite"].includes(String(input.mode))) ||
            (name === "odoo_db" && action !== "dump" && !(action === "neutralize" && input.stdout))) review?.invalidate();
        try {
          return text(await run(args, signal));
        } catch (error) {
          // A passing focused replay can confirm an outcome after the suite.
          // A failing one must never leave a green review behind.
          if (name === "odoo_test" || disposable) review?.invalidate();
          throw error;
        }
      },
    });
  }

  operation("odoo_module", "Inspect or change selected addons on the shared QA database",
    "with action=status before setup, install for a baseline and upgrade after edits.", [
    'Check the baseline with {"addons":["/srv/addons/loan"],"action":"status"}. Use list for installed and pending modules. For either omit args or use an empty list.',
    "Install related addons together on a fresh database or upgrade them together on a populated one. Odoo resolves dependency order. Reserve reinit for debugging noupdate data and dependents. It skips migrations.",
    "On an existing database, --dry-run and --outdated use the module CLI. Omit server options and disposable with either flag.",
    "Use uninstall to check removal or force-demo to load database-wide demo data. Both default to a disposable install.",
  ].join("\n"), {
    with_demo: flag("Fresh install only. Include demo data."),
    skip_auto_install: flag("Install, upgrade or reinit. Skip automatic installation. Use --skip-auto-install=false to re-enable it for this call."),
    load_language: strings("Install, upgrade or reinit. Full Odoo locale codes, e.g. vi_VN."),
    i18n_overwrite: flag("Upgrade only. Replace existing translations."),
    pre_upgrade_scripts: strings("Upgrade only. Trusted addon-relative Python files to run before base loads."),
    dry_run: flag("Preview install, upgrade or uninstall on the existing task database."),
    outdated: flag("Upgrade only when the version on disk is newer."),
    disposable: flag("Uninstall or force-demo only. Set false only to change the populated QA database."),
  });

  operation("odoo_test", "Run focused Python, HTTP, browser, Hoot or standalone tests",
    "to reproduce failures. Choose selector, file or test_tags. For standalone tests add only an optional tag.", [
    "Run the standard addon suite with addons alone. For Python tests use selector and optional tag, or tag alone. For JS use selector=hoot without tag.",
    "Use file or test_tags as an alternative to selector and tag. Pi scopes each expression to selected addons.",
    "Browser and Hoot tests require Chromium and websocket-client. Recording video also needs ffmpeg.",
    "Use mode=registry for disposable installation, registry lint, views, bundles, demo and translation checks. Use mode=suite for populated upgrade, per-addon tests, Hoot and visual screenshot checks. Neither accepts filters.",
    "For @standalone functions that change modules use mode=standalone on a disposable install. Only tag may accompany this mode.",
  ].join("\n"), {
    mode: Type.Optional(StringEnum(["run", "upgrade", "install", "standalone", "registry", "suite"], {
      description: "Default run uses the installed schema. Choose upgrade after data changes or install for a new database.",
    })),
    visual: flag("With mode=suite require visual tests and screenshots."),
    selector: option("Class, Class.test_method or hoot."),
    tag: option("Python tag (standard by default, * for all) or standalone tag."),
    file: option("One addon-relative Python test file under tests/."),
    test_tags: strings("One native spec per entry, e.g. :TestLoan.test_confirm or -slow. Syntax [-][tag][/module][:class][.method][[params]]."),
    screencasts: option("Directory for browser recordings. Omit to inherit."),
    screenshots, port, debug, log_handler: logHandler, log_level: logLevel, limit_time_real: limitTimeReal,
  });

  operation("odoo_shell", "Execute Odoo ORM operations in a Python shell on the QA database",
    "to reproduce business workflows, prepare fixtures or check access as a user. Print results.", [
    "Execute Odoo ORM operations with the full Python ORM API. Each call starts a fresh odoo-bin shell on the shared task database.",
    "env is the environment and self is env.user. Use env['model'] or env.ref(xmlid), call business methods and import Command from odoo.fields for x2many updates.",
    "Pending changes roll back on exit. Call env.cr.commit() only for intended fixtures. This shell is unsandboxed. Use trusted code and avoid file changes or external effects.",
    "https://www.odoo.com/documentation/20.0/developer/reference/backend/orm.html",
  ].join("\n"), {
    code: Type.String({ description: "Python script up to 32000 characters. Use print(), e.g. print(env.user.company_id.name)." }),
    user: option("Non-superuser res.users XML ID for access checks. Omit to run as superuser."),
    debug, log_handler: logHandler, log_level: logLevel,
  });

  operation("odoo_db", "Manage or neutralize the task's QA database",
    "to initialize or restore QA data. Preview neutralize with --stdout before applying SQL.", [
    "Use init for a fresh base or load to restore a trusted ZIP. Both require an absent database. Use dump to export the current database.",
    "For an existing database preview SQL with action=neutralize and args=[\"--stdout\"]. Omit the flag to apply. Check remaining integrations. Drop only after review.",
  ].join("\n"), {
    language: option("Init only. Default locale code."),
    country: option("Init only. Two-letter company country code, e.g. VN."),
    with_demo: flag("Init only. Include demo data."),
    format: Type.Optional(StringEnum(["zip", "dump"], { description: "Dump only. Default ZIP includes the filestore. Select dump for raw pg_dump output." })),
    no_filestore: flag("Exclude the filestore from a ZIP dump."),
    archive: option("Load requires the ZIP path returned by this task's dump."),
    neutralize: flag("Load only. Neutralize integrations during restore."),
    move: flag("Load only. Preserve the database UUID."),
    stdout: flag("Neutralize only. Print SQL without applying it."),
  });

  operation("odoo_populate", "Generate, resume or duplicate QA fixtures",
    "for volume tests. Use prepare if populate is missing or needs a rescan. Use duplicate for existing records.", [
    "Use prepare to install populate or rescan blueprints. Use generate for new data. fake.* requires Faker.",
    "Use resume for an interrupted run with its stored settings. Use duplicate independently of populate to copy existing records.",
  ].join("\n"), {
    blueprint: option("Generate requires a blueprint name or XML ID."),
    seed: Type.Optional(Type.Integer({ description: "Generate with a fixed seed for reproducible results." })),
    scale: Type.Optional(Type.Number({ description: "Positive multiplier for blueprint counts." })),
    jobs: option("Generate with a positive worker count or auto for all CPU threads."),
    session: Type.Optional(Type.Integer({ description: "Resume this session ID. Omit for the latest unfinished run." })),
    profile: flag("Save profiler traces for generate or resume."),
    models: strings("Duplicate requires model names, e.g. res.partner."),
    factors: Type.Optional(Type.Array(Type.Integer(), { description: "Duplicate requires positive copy counts in model order. The last count repeats." })),
    sep: option("Duplicate only. One character before text suffixes."),
  });

  operation("odoo_i18n", "Activate languages, import catalogs or export addon terms",
    "for translation QA. Export before catalog edits and check shipped terms separately on install and upgrade.", [
    "Use loadlang to activate locales. Export to logs before translating. Omit --language for a POT template or repeat it for one PO per locale.",
    "Export combines selected modules. For import select one addon, one active locale and one or more catalogs.",
  ].join("\n"), {
    language: strings("Locale codes. Required for loadlang, CSV export and import. Import accepts exactly one code."),
    file: strings("Import requires addon-relative i18n/*.po or i18n/*.csv paths."),
    overwrite: flag("Import only. Replace existing translations."),
    format: Type.Optional(StringEnum(["po", "pot", "csv", "tgz"], { description: "Export format. CSV requires a locale." })),
  });

  operation("odoo_source", "Scaffold, count lines, migrate or check addon source",
    "to lint Python, count lines or preview scaffolds, upgrade_code migrations and JS changes.", [
    "Previews run per addon. Use scaffold at unused addon paths or cloc for a baseline. For upgrade_code choose --script or an inclusive range starting at --from.",
    "Use check-diff after edits for Python, XML, JS, CSS/SCSS, manifest and native static checks.",
    "Use python-lint-diff for changed Python files (Ruff on changed lines) or python-lint-all for all addon Python files. Both compile and run Odoo Pylint without formatting.",
    "Use lint-diff or format-diff since the task base, lint-all or format-all for addon JS, format-staged for the Git index. JS actions take no extra options.",
    "Inspect private previews and apply selected changes with edit or write.",
  ].join("\n"), {
    verbose: flag("Cloc only. Report per-file counts."),
    paths: strings("Cloc only. Addon-relative directories to count."),
    template: Type.Optional(StringEnum(["default", "theme"], { description: "Scaffold template." })),
    script: option("One Community migration filename under odoo/upgrade_code/. Omit from and to."),
    from: option("First migration version, e.g. 19.0. Omit script."),
    to: option("Last migration version. Requires from. Defaults to the checkout version."),
    glob: option("Restrict upgrade_code to matching files, e.g. **/*.xml."),
    dry_run: flag("Upgrade_code only. List proposed changes without rewriting the preview."),
  });

  operation("odoo_server", "Start or stop a local QA server",
    "for interactive diagnosis. Stop it before shell calls, tests, database changes or full verification.", [
    "Use start on the shared QA database and open the returned loopback URL. Stop this session's server with the same addons and action=stop. Omit all start options.",
    "Reload and all need inotify or watchdog. Avoid xml and all during translation QA.",
  ].join("\n"), {
    port, debug, log_handler: logHandler, log_level: logLevel, limit_time_real: limitTimeReal,
    max_cron_threads: Type.Optional(Type.Integer({ description: "Start only. Set zero to pause scheduled jobs." })),
    dev: Type.Optional(Type.Array(StringEnum(["access", "qweb", "reload", "xml", "replica", "all"]), {
      description: "Developer features for this server session.",
    })),
  });
}
