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
  description: "Absolute addon directories in one Git repository. QA uses test_<first contract addon> or the first listed addon outside tasks. Select one for files, imports or pre-upgrade scripts.",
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
    description: "One --flag, --flag=false or --name=value per entry. Repeat for multiple values.\n" +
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

// Pi's strict schema supports one scalar selector. Translate it into the
// runner's mutually exclusive fields before applying their syntax checks.
function normalizeTest(input: Options) {
  if (input.visual === false) delete input.visual;
  if (input.visual && input.mode !== "suite") throw new Error("Use visual only with mode=suite.");
  const { selector, mode } = input;
  if (mode === "standalone") {
    if (Object.keys(input).some(key => key !== "mode" && key !== "selector")) {
      throw new Error("Standalone tests accept only mode and an optional selector for the tag.");
    }
    if (typeof selector === "string") {
      input.tag = selector;
      delete input.selector;
    }
    return;
  }
  if (selector === undefined) return;
  if (mode === "registry" || mode === "suite") throw new Error("Omit selector for registry and suite.");
  if (typeof selector !== "string") throw new Error("Supply one test selector.");
  if (selector.startsWith("tests/")) {
    if (!/^tests\/(?:\w+\/)*\w+\.py$/.test(selector)) throw new Error("Choose a Python file under tests/.");
    input.file = selector;
    delete input.selector;
  } else if (selector.startsWith("tags:")) {
    // A native parameter list can contain commas, e.g. TestLoan.test_case[a,b].
    input.test_tags = selector.slice(5).split(/,(?![^\[\]]*\])/).map(spec => spec.trim());
    delete input.selector;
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
  if (name === "odoo_test") normalizeTest(input);
  validateFields(name, { addons, ...input });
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
    description: "Verify the final changes on a fresh install and populated upgrade. Pass all contract addons in order and the shared database. For UI changes set visual=true and inspect every screenshot with describe_screenshot.",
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

  function operation(name: string, label: string, guideline: string, description: string,
                     options: Record<string, ArgumentField>) {
    pi.registerTool({
      name, label, promptSnippet: label, promptGuidelines: [guideline],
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

  operation("odoo_module", "Inspect, install or update addons",
    "Use odoo_module for lifecycle changes without tests.",
    "Check prerequisites with status or inspect installed addons with list. Install a baseline or upgrade existing data. Reinit skips migrations. Uninstall and force-demo default to a disposable database.", {
    with_demo: flag("Fresh install only. Include demo data."),
    skip_auto_install: flag("Install, upgrade or reinit. Skip automatic installation. Use --skip-auto-install=false to re-enable it for this call."),
    load_language: strings("Install, upgrade or reinit. Full Odoo locale codes, e.g. vi_VN."),
    i18n_overwrite: flag("Upgrade only. Replace existing translations."),
    pre_upgrade_scripts: strings("Upgrade only. Trusted addon-relative Python files to run before base loads."),
    dry_run: flag("Preview install, upgrade or uninstall on the existing task database."),
    outdated: flag("Upgrade only when the version on disk is newer."),
    disposable: flag("Uninstall or force-demo only. Set false only to change the populated QA database."),
  });

  operation("odoo_test", "Run addon tests or reproduce a failure",
    "Use odoo_test with one selector for a focused run. Omit it for standard tests.",
    "Run Python, browser or Hoot tests. Registry checks a fresh install. Suite upgrades populated data and runs addon, Hoot and visual tests. Standalone runs lifecycle tests on a disposable install with only an optional tag selector.", {
    mode: Type.Optional(StringEnum(["run", "upgrade", "install", "standalone", "registry", "suite"], {
      description: "Default run uses the installed schema. Choose upgrade after data changes or install for a new database.",
    })),
    visual: flag("With mode=suite require visual tests and screenshots."),
    selector: option("Class, Class.test_method, hoot, tests/path.py or tags: followed by comma-separated native test specs scoped to the selected addons. For standalone use a bare tag. Omit for registry and suite."),
    screencasts: option("Directory for browser recordings. Omit to inherit."),
    screenshots, port, debug, log_handler: logHandler, log_level: logLevel, limit_time_real: limitTimeReal,
  });

  operation("odoo_shell", "Inspect records, prepare fixtures or check access",
    "Use odoo_shell with a user XML ID for access checks. It defaults to superuser.",
    "Run trusted Python with the Odoo ORM in a fresh, unsandboxed shell. Use env and print results. Changes roll back on exit. Call env.cr.commit() only for intended fixtures. Avoid file changes and external effects.", {
    code: Type.String({ description: "Python script up to 32000 characters. Use print(), e.g. print(env.user.company_id.name)." }),
    user: option("Non-superuser res.users XML ID for access checks. Omit to run as superuser."),
    debug, log_handler: logHandler, log_level: logLevel,
  });

  operation("odoo_db", "Create, back up, restore or neutralize a QA database",
    "Keep the task database until review is complete. Use odoo_db only on task-owned databases.",
    "Init and load require an absent database. Restore a trusted ZIP from dump. Preview neutralization SQL with --stdout before applying it. Check remaining integrations.", {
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

  operation("odoo_populate", "Generate test data for volume checks",
    "Use odoo_populate for bulk fixtures and odoo_shell for individual records.",
    "Prepare installs populate or refreshes blueprints. Generate from a blueprint with an optional seed, resume an interrupted run, or duplicate existing records by model and factor.", {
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

  operation("odoo_i18n", "Activate languages and check translations",
    "Use odoo_i18n to compare shipped catalogs with exported terms.",
    "Activate locales with loadlang. Export to logs as POT by default or specify languages for PO files. Import catalogs for one addon and one active locale.", {
    language: strings("Locale codes. Required for loadlang, CSV export and import. Import accepts exactly one code."),
    file: strings("Import requires addon-relative i18n/*.po or i18n/*.csv paths."),
    overwrite: flag("Import only. Replace existing translations."),
    format: Type.Optional(StringEnum(["po", "pot", "csv", "tgz"], { description: "Export format. CSV requires a locale." })),
  });

  operation("odoo_source", "Check addon source or preview code changes",
    "Use odoo_source for static checks, scaffolding, line counts and migration previews.",
    "check-diff covers Python, XML, JS, styles and native lint. python-lint-diff and python-lint-all check Python without formatting. Other lint and format actions target JS. Inspect previews before applying edits.", {
    verbose: flag("Cloc only. Report per-file counts."),
    paths: strings("Cloc only. Addon-relative directories to count."),
    template: Type.Optional(StringEnum(["default", "theme"], { description: "Scaffold template." })),
    script: option("One Community migration filename under odoo/upgrade_code/. Omit from and to."),
    from: option("First migration version, e.g. 19.0. Omit script."),
    to: option("Last migration version. Requires from. Defaults to the checkout version."),
    glob: option("Restrict upgrade_code to matching files, e.g. **/*.xml."),
    dry_run: flag("Upgrade_code only. List proposed changes without rewriting the preview."),
  });

  operation("odoo_server", "Start or stop a local server for manual UI checks",
    "Stop odoo_server before shell calls, tests, database changes or verification.",
    "Start returns a loopback URL for the task database. Stop with the same addons and no start options. Avoid xml and all developer modes during translation checks.", {
    port, debug, log_handler: logHandler, log_level: logLevel, limit_time_real: limitTimeReal,
    max_cron_threads: Type.Optional(Type.Integer({ description: "Start only. Set zero to pause scheduled jobs." })),
    dev: Type.Optional(Type.Array(StringEnum(["access", "qweb", "reload", "xml", "replica", "all"]), {
      description: "Developer features for this server session.",
    })),
  });
}
