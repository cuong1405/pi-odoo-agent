/** Pi passes argv directly. Only odoo_shell accepts Python, via Odoo's stdin. */
import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
const port = Type.Optional(Type.Integer({ description: "HTTP port for verification. Omit or use 0 for automatic allocation." }));
const debug = strings("Loggers to enable at DEBUG level, e.g. odoo.http or odoo.sql_db.");
const logHandler = strings("Native LOGGER:LEVEL rules, e.g. odoo.http:DEBUG. Omit to inherit logging rules.");
const logLevel = Type.Optional(StringEnum([
  "info", "debug_rpc", "warn", "test", "critical", "runbot",
  "debug_sql", "error", "debug", "debug_rpc_answer", "notset",
], { description: "Native Odoo log level for the run. Omit to inherit." }));
const screenshots = option("Absolute screenshot directory. Omit to use the configured Odoo path.");
const limitTimeReal = Type.Optional(Type.Integer({ description: "Wall-clock limit in seconds. Zero disables this limit. Omit to inherit." }));
const sampling = { type: "json_schema", strict: "prefer" } as const;
const helper = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

const actions: Record<string, Record<string, string>> = JSON.parse(readFileSync(helper("actions.json"), "utf8"));

type ArgumentField = TSchema & {
  type?: string;
  description?: string;
  items?: ArgumentField;
  enum?: readonly string[];
};

function optionName(key: string) {
  return "--" + key.replaceAll("_", "-");
}

function migrationDatabase(primary: string) {
  if (primary.length <= 55) return primary + "-upgrade";
  const hash = createHash("sha256").update(primary).digest("hex").slice(0, 12);
  return primary.slice(0, 42) + "-" + hash + "-upgrade";
}

async function withBaseline(root: string, base: string, paths: string[], execute: (tree: string, dirs: string[]) => Promise<string>) {
  const temp = mkdtempSync("/tmp/pi-odoo-");
  const tree = path.join(temp, path.basename(root));
  const worktree = (...args: string[]) => execFileSync("git", [
    "-C", root, "-c", "core.hooksPath=/dev/null", "worktree", ...args,
  ], { stdio: "pipe" });
  try {
    worktree("add", "--detach", tree, base);
    const dirs = paths.map(dir => path.join(tree, path.relative(root, dir)));
    if (dirs.some(dir => !existsSync(path.join(dir, "__manifest__.py"))) || addonRoot(dirs, root) !== tree) {
      throw new Error("Select addons present at the task base.");
    }
    return await execute(tree, dirs);
  } finally {
    try {
      if (existsSync(path.join(tree, ".git"))) worktree("remove", "--force", tree);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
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
    const key = flag.replaceAll("-", "_");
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

// Strict structured calls can fill optional fields with placeholders.
function omitPlaceholders(name: string, input: Options) {
  if (name === "odoo_shell" && input.user === "") delete input.user;
  if (name === "odoo_verify") {
    if (input.port === 0) delete input.port;
    if (input.screenshots === "") delete input.screenshots;
    if (input.screencasts === "") delete input.screencasts;
  }
  for (const key of ["debug", "log_handler"]) {
    const values = input[key];
    if (Array.isArray(values) && !values.length) delete input[key];
  }
}

function normalizeTest(input: Options, addons: unknown) {
  const selector = String(input.selector ?? "").trim();
  const hoot = /^hoot\/(\w+)\[([^\[\]\\\r\n]+)\]$/.exec(selector);
  if (hoot) {
    const [, addon, filters] = hoot;
    const paths = filters.split(/,(?=-?@)/);
    const parent = path.posix.dirname(paths[0]);
    if (!Array.isArray(addons) || !addons.some(dir => path.basename(dir) === addon)
        || paths.some(item => !item.startsWith(`@${addon}/`) || item.endsWith("/") || path.posix.dirname(item) !== parent)) {
      throw new Error("Use HOOT paths from one suite in a selected addon, e.g. hoot/web[@web/core].");
    }
    input.selector = selector;
    return;
  }
  const specs = selector.split(",").map(spec => spec.trim());
  const cls = specs[0].split(".")[0];
  if (!/^:[A-Za-z_]\w*$/.test(cls) || cls === ":hoot"
      || (selector !== cls && specs.some(spec => spec.split(".")[0] !== cls || !/^:\w+\.test\w+$/.test(spec)))) {
    throw new Error("Select one Python class (:TestLoan), methods from it (:TestLoan.test_a,:TestLoan.test_b), or a HOOT path (hoot/web[@web/core]).");
  }
  input.selector = specs.map(spec => spec.slice(1)).join(",");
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
  if ("database" in input) throw new Error("Omit database. QA databases are selected automatically.");
  if (["odoo_shell", "odoo_verify"].includes(name)) omitPlaceholders(name, input);
  if (name === "odoo_test") normalizeTest(input, addons);
  validateFields(name, { addons, ...input });
  switch (name) {
    case "odoo_server":
      if (typeof input.max_cron_threads === "number" && input.max_cron_threads < 0) {
        throw new Error("Use zero or more cron threads.");
      }
      break;
    case "odoo_migration":
      if (!["prepare", "upgrade", "check"].includes(String(input.action))) throw new Error("Choose prepare, upgrade or check.");
      if (input.action === "upgrade") {
        if ("code" in input) throw new Error("Omit code for upgrade.");
        break;
      }
      // prepare and check use the same ORM shell input as odoo_shell.
    case "odoo_shell":
      if (typeof input.code !== "string" || !input.code.trim() || input.code.includes("\0") || [...input.code].length > 32000) {
        throw new Error("Supply nonempty Python code up to 32000 characters.");
      }
      break;
    case "odoo_module":
      if (input.dry_run || input.outdated) {
        const extra = Object.keys(input).filter(key => !["action", "dry_run", "outdated", "log_handler", "log_level"].includes(key));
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

// Odoo logs the address only after binding. Startup may precede log creation.
async function serverUrl(log: string) {
  const text = await readFile(log, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const port = /odoo\.service\.server: HTTP service running on 127\.0\.0\.1:([1-9]\d{0,4})[ \t]*\r?\n/.exec(text)?.[1];
  if (port && Number(port) <= 65535) return "http://127.0.0.1:" + port;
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
    const review = request.resolve?.(paths, cwd);
    const base = review?.base ?? git(root, ["rev-parse", "HEAD"])?.trim();
    if (!base || git(root, ["merge-base", "--is-ancestor", base, "HEAD"]) === undefined) {
      throw new Error("Addon repository must contain the task base or a valid HEAD.");
    }
    const module = paths.map(dir => path.basename(dir)).join(",");
    const database = "test_" + path.basename((review?.addons ?? paths)[0]);
    return { module, database, root, base, review };
  }

  async function run(args: string[], signal?: AbortSignal, testOutput = false) {
    signal?.throwIfAborted();
    const result = await pi.exec("env", args, { cwd: checkout, signal, maxBuffer: 1024 * 1024 });
    signal?.throwIfAborted();
    if (result.code || result.killed || result.truncated || !result.stdout.trim()) {
      const message = result.stderr || result.stdout || "Odoo operation ended without output.";
      // The runner already extracts test diagnostics from the full log.
      throw new Error(testOutput ? message.trim() : failure(message));
    }
    return result.stdout.trim();
  }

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
      const { log } = JSON.parse(line) as { log: string };
      let url: string | undefined;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        await delay(300, undefined, { signal });
        url ??= await serverUrl(log);
        if (!url) continue;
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

  function operation(name: string, label: string, guideline: string | string[], description: string,
                     options: Record<string, ArgumentField>) {
    if (["odoo_module", "odoo_db", "odoo_i18n", "odoo_populate"].includes(name)) {
      options = { ...options, log_handler: logHandler, log_level: logLevel };
    }
    pi.registerTool({
      name, label, promptSnippet: label, promptGuidelines: Array.isArray(guideline) ? guideline : [guideline],
      description, exposure: "direct", executionMode: "sequential",
      constrainedSampling: sampling,
      parameters: parameters(name, options),
      async execute(_id, params, signal, onUpdate, ctx) {
        const fields = params as {
          addons: string[]; action?: string; args?: string[];
        };
        const { addons: value, action: selectedAction, args: actionArgs } = fields;
        const payload = actions[name]
          ? { addons: value, action: selectedAction, ...parseActionArgs(actionArgs ?? [], options) }
          : fields;
        const input = operationInput(name, payload);
        const action = String(input.action);
        const source = name === "odoo_source";
        const { database: primary, base, module, root, review } = target(value, ctx.cwd, source && action === "scaffold");
        if (value.length > 1 && (input.file || input.pre_upgrade_scripts)) {
          throw new Error("Choose one addon for addon-relative files or pre-upgrade scripts.");
        }
        const migration = name === "odoo_migration";
        if (migration && !review?.base) throw new Error("Migration requires a pinned task base.");
        const database = migration ? migrationDatabase(primary) : primary;
        const command = (dirs = value, tree?: string) => {
          const selection = { addons: dirs, database, ...(tree && { root, tree }) };
          if (migration) {
            const scope = [ctx.sessionManager.getSessionId(), base, value];
            Object.assign(selection, {
              snapshot: createHash("sha256").update(JSON.stringify(scope)).digest("hex"),
              revision: action === "prepare" ? base : verificationScope(new Set([root]), base).digest,
            });
          }
          return [...launch(), helper("operations.py"), name, JSON.stringify(selection), logs, JSON.stringify(input)];
        };
        if (source && action.endsWith("-diff")) input.base = base;
        const verify = name === "odoo_verify";
        if (verify) {
          if (!review?.canVerify) throw new Error("Full verification is available only during managed review after saving initial verdicts.");
          if (JSON.stringify(value) !== JSON.stringify(review.addons)) {
            throw new Error("Full verification requires all contract addons in order.");
          }
          input.base = base;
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
          return text(await start(database, command(), signal));
        }
        if (server && !source && name !== "odoo_i18n") throw new Error("Stop odoo_server first.");
        if (migration && action === "prepare") {
          signal?.throwIfAborted();
          return text(await withBaseline(root, base, value, (tree, dirs) =>
            run(command(dirs, tree), signal, name === "odoo_test")));
        }
        if (!verify) return text(await run(command(), signal, name === "odoo_test"));

        const roots = new Set(review?.roots);
        roots.add(root);
        const before = verificationScope(roots, base);
        onUpdate?.(text("Checking " + module));
        try {
          const report = JSON.parse(await run(command(), signal, true)) as {
            module: string; checks: string[]; screenshots: string[]; log?: string; logs?: string[]; evidence?: string[];
          };
          if (report.module !== module || !report.checks?.length || !Array.isArray(report.screenshots) ||
              !report.log) {
            throw new Error("Incomplete verification result for " + module);
          }
          if (before.digest !== verificationScope(roots, base).digest) throw new Error("Files changed during verification. Rerun.");
          const summary = report.checks.join(", ");
          return text([module + " " + summary, ...(report.evidence ?? []), report.log, ...(report.logs ?? []), ...report.screenshots].filter(Boolean).join("\n"));
        } catch (error) {
          signal?.throwIfAborted();
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error("Verification failed for " + module + "\n" + reason);
        }
      },
    });
  }

  operation("odoo_verify", "Run full contract verification during review", [
    "Use odoo_verify ONLY in managed review AFTER saving initial review.results. Missing evidence for one case → use a focused test.",
    "Check reports before odoo_verify. ONE successful full run per relevant state. NEVER repeat “to be safe”, after a reload, for a new commit hash or revised verdicts.",
    "Retry a failed odoo_verify ONLY after correcting the cause. Diagnose with focused tests or probes.",
  ], "Checks source, fresh installation, assets, demo data, populated upgrade and addon suites. Runs detected visual classes separately. Returns results and log paths.", {
    addons: Type.Array(Type.String(), { minItems: 1, description: "ALL absolute addon directories in exact contract order. No subsets or duplicates." }),
    visual: flag("Set true ONLY to require a Test...Visual class. Detected visual classes run automatically. Omit otherwise."),
    screencasts: option("Absolute browser recording directory. Omit to inherit."),
    screenshots, port, log_handler: logHandler, log_level: logLevel, limit_time_real: limitTimeReal,
  });

  operation("odoo_migration", "Rehearse an addon upgrade on isolated data",
    "Rehearse upgrades with odoo_migration. Preserve addon order.",
    "Same Odoo version only. Prepare installs pinned base and snapshots fixtures. Upgrade restores snapshot and applies current code. Check asserts results. After fixes repeat upgrade and check. Prepare again only for new fixtures.", {
    action: StringEnum(["prepare", "upgrade", "check"], { description: "Run prepare, upgrade, then check." }),
    code: option("Required for prepare and check. Omit for upgrade. Trusted ORM Python with env as superuser. Seed records in prepare. Assert and print results in check. No explicit commits or external effects. Up to 32000 characters."),
  });

  operation("odoo_module", "Inspect, install or update addons",
    "Use odoo_module for lifecycle changes without tests.",
    "Status checks prerequisites. List shows installed addons. Reinit skips migrations. Uninstall and force-demo default to disposable databases.", {
    with_demo: flag("Fresh install only. Include demo data."),
    skip_auto_install: flag("Install, upgrade or reinit. Skip automatic installation. Use --skip-auto-install=false to re-enable it for this call."),
    load_language: strings("Install, upgrade or reinit. Full Odoo locale codes, e.g. vi_VN."),
    i18n_overwrite: flag("Upgrade only. Replace existing translations."),
    pre_upgrade_scripts: strings("Upgrade only. Trusted addon-relative Python files to run before base loads."),
    dry_run: flag("Preview install, upgrade or uninstall on the existing task database."),
    outdated: flag("Upgrade only when the version on disk is newer."),
    disposable: flag("Uninstall or force-demo only. Set false only to change the populated QA database."),
  });

  operation("odoo_test", "Prove missing checks with exact test methods only", [
    "Before EACH odoo_test call, name the unproven acceptance check or reproduced defect and why evidence is missing or stale. Cannot name both → SKIP. Reuse passing evidence across assignments.",
    "Finish related edits first. Business logic → affected methods only. Assertion → that test only. Shared fixture or helper → dependent tests only.",
    "NEVER cycle through classes, sequentially OR in parallel. NEVER reconstruct a suite with odoo_test. Rejected selector → narrow to exact methods. NEVER broaden.",
    "Passing check still valid → STOP. No reassurance runs. Documentation, comments, formatting and behavior-neutral imports → static checks only.",
  ], "Run only methods that need evidence. Stop odoo_server first. Check executed and skipped counts. Never run concurrent tests on the same database.", {
    addons: Type.Array(Type.String(), { minItems: 1, description: "Only affected absolute addon directories from one Git repository." }),
    selector: Type.String({ minLength: 1, description: "Copy exact names from source. Batch methods of ONE class as :TestLoan.test_a,:TestLoan.test_b. Whole class ONLY if EVERY method independently needs evidence. HOOT: hoot/web[@web/core] or sibling paths in one suite." }),
    mode: StringEnum(["run", "upgrade", "install"], {
      description: "Use run for installed addons. Use upgrade only when changes require a module update. Use install only for uninstalled addons.",
    }),
  });

  operation("odoo_shell", "Inspect records, prepare fixtures or check access",
    "Access checks require a user XML ID in odoo_shell. Default superuser.",
    "Unsandboxed Odoo ORM shell. Trusted Python only. Use env and print. Changes roll back on exit. Commit only intended fixtures. Never change files or trigger external effects.", {
    code: Type.String({ description: "Python script up to 32000 characters. Use print(), e.g. print(env.user.company_id.name)." }),
    user: option("Non-superuser res.users XML ID for access checks. Omit or leave empty to run as superuser."),
    debug, log_handler: logHandler, log_level: logLevel,
  });

  operation("odoo_db", "Create, back up, restore or neutralize a QA database",
    "Use odoo_db only on task databases. Keep primary QA populated.",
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
    "Prepare installs populate or refreshes blueprints. Generate with an optional seed, resume runs or duplicate records by model and factor.", {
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
    "Activate locales with loadlang. Export to logs as POT or specify languages for PO. Import one addon and active locale at a time.", {
    language: strings("Locale codes. Required for loadlang, CSV export and import. Import accepts exactly one code."),
    file: strings("Import requires addon-relative i18n/*.po or i18n/*.csv paths."),
    overwrite: flag("Import only. Replace existing translations."),
    format: Type.Optional(StringEnum(["po", "pot", "csv", "tgz"], { description: "Export format. CSV requires a locale." })),
  });

  operation("odoo_source", "Check addon source, format Python or preview changes",
    "Use odoo_source for lint, formatting, scaffolding, line counts and migration previews.",
    "check-diff covers Python, XML, JS, styles and native lint. Use -diff since the task base or -all for selected addons. python-format actions run Ruff in place on whole files. js-format actions produce previews. Inspect the diff.", {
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
    "Start returns loopback URL. Stop with same addons only. Never use xml or all dev modes for translation checks.", {
    debug, log_handler: logHandler, log_level: logLevel, limit_time_real: limitTimeReal,
    max_cron_threads: Type.Optional(Type.Integer({ description: "Start only. Set zero to pause scheduled jobs." })),
    dev: Type.Optional(Type.Array(StringEnum(["access", "qweb", "reload", "xml", "replica", "all"]), {
      description: "Developer features for this server session.",
    })),
  });
}
