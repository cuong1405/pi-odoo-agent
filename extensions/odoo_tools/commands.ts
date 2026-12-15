/** Pi passes argv directly. Only odoo_shell accepts Python, via Odoo's stdin. */
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { REVIEW_CONTEXT, type ReviewRequest, git, repoRoot, verificationScope } from "./scope.ts";

const addon = Type.String({ minLength: 1, description: "Custom addon directory. QA uses test_<directory name>." });
const addons_path = Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1, description: "Extra addon directories for dependencies outside Community and the target's siblings. Repeat on each call that needs them.",
}));
const port = Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "HTTP port for this call. Omit to try Odoo's default and fall back to a free port." }));
const model = Type.String({ pattern: "^[a-z][a-z0-9_.]*$" });
const actor = Type.Optional(Type.String({ pattern: "^[a-z_][a-z0-9_]*\\.[a-zA-Z0-9_.-]+$", description: "Non-superuser res.users XML ID to select an actor." }));
const language = Type.String({ pattern: "^[a-z]{2,3}([_@][A-Za-z0-9]+)*$" });
const catalog = Type.String({ pattern: "^i18n/[A-Za-z0-9_@.-]+\\.(po|csv)$" });
const version = Type.String({ pattern: "^[0-9]+(\\.[0-9]+)*$" });
const many = (item: TSchema) => Type.Union([item, Type.Array(item, { minItems: 1 })]);
const debug = Type.Optional(many(Type.String({
  pattern: "^[a-zA-Z_]\\w*(?:\\.\\w+)*$", description: "Logger or list for DEBUG output, e.g. odoo.http or odoo.sql_db.",
})));
const helper = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

// Keep the public call flat. Pi validates draft-7 dependencies before execute.
// The outer object supplies field types. The selected branch closes the set of
// allowed fields, even for false and zero. Python reads the same action table.
const actions: Record<string, Record<string, string>> = JSON.parse(readFileSync(helper("actions.json"), "utf8"));
const jsActions = Object.keys(actions.odoo_source).filter(name => /^(lint|format)-/.test(name));
const only = (...fields: string[]) => ({
  type: "object",
  properties: Object.fromEntries(["addon", "addons_path", ...fields].map(key => [key, {}])),
  additionalProperties: false,
});
const when = (field: string, value: string | boolean, rule: object) => ({
  if: { required: [field], properties: { [field]: { const: value } } }, then: rule,
});

function parameters(name: string, options: Record<string, TSchema>, dependencies: Record<string, object>) {
  const spec = actions[name];
  if (!spec) return Type.Object({ addon, addons_path, ...options }, { additionalProperties: false, dependencies });
  const usage: string[] = [];
  const branches = Object.entries(spec).map(([action, fields]) => {
    const keys = fields.split(" ").filter(Boolean);
    const args = keys.map(k => k.startsWith("?") ? "[" + k.slice(1) + "]" : k);
    usage.push([action, ...args].join(" "));
    const alternatives = keys.find(k => k.includes("|"))?.split("|");
    const branch = only(...keys.flatMap(k => k.replace(/^\?/, "").split("|")));
    return {
      ...branch,
      properties: { action: { const: action }, ...branch.properties },
      required: ["action", ...keys.filter(k => !k.startsWith("?") && !k.includes("|"))],
      ...(alternatives && { oneOf: alternatives.map(key => ({ required: [key] })) }),
    };
  });
  const action = StringEnum(Object.keys(spec), {
    description: "Pass addon, optional addons_path and only the chosen action's fields. Brackets mean optional. Choose one of alternatives separated by |. Omit unused fields, even false.\n" + usage.join("\n"),
  });
  return Type.Object({ addon, addons_path, action, ...options }, {
    additionalProperties: false,
    dependencies: { ...dependencies, action: { anyOf: branches } },
  });
}

function failure(message: string) {
  const lines = message.trim().split("\n");
  // Keep the stage/log pointer and the actual exception, even for a deep traceback.
  return message.length <= 1100 ? message.trim() : lines[0].slice(0, 300) + "\n…\n" + message.trim().slice(-750);
}

export function registerCommands(pi: ExtensionAPI, active: () => boolean, checkout: string, logs: string) {
  const workspace = path.dirname(checkout);
  const python = path.join(workspace, ".venv/bin/python");

  function resolveDirectory(value: string, cwd: string) {
    return path.resolve(cwd, value.replace(/^@/, "").replace(/^~\//, os.homedir() + "/"));
  }

  function launch(addon: string, cwd: string, dependencies: string[] = []) {
    // Odoo reads its rc file during import, before any command parses argv.
    // Use the same addon discovery for the helpers and all native subprocesses.
    const paths = [path.dirname(addon), ...dependencies.map(dir => realpathSync(resolveDirectory(dir, cwd)))];
    if (paths.some(dir => /[,?*\[]/.test(dir))) throw new Error("Odoo addon directories cannot contain commas or glob characters.");
    return ["PYTHONPATH=" + checkout, "ODOO_RC=/dev/null", "ODOO_ADDONS_PATH=" + [...new Set(paths)].join(","), python, "-B"];
  }

  function target(value: string, cwd: string, scaffold = false) {
    const absolute = resolveDirectory(value, cwd);
    const directory = realpathSync(scaffold ? path.dirname(absolute) : absolute);
    const addon = scaffold ? path.join(directory, path.basename(absolute)) : directory;
    const module = path.basename(addon);
    if (!/^[a-z_][a-z0-9_]{0,57}$/.test(module) || ["all", "base"].includes(module) ||
        addon.startsWith(checkout + path.sep) || (scaffold ? existsSync(addon) : !existsSync(path.join(addon, "__manifest__.py")))) {
      throw new Error(scaffold ? "Choose an unused custom addon path." : "Expected a custom addon directory with __manifest__.py.");
    }
    const root = repoRoot(directory);
    if (!root) throw new Error("Addon must belong to a Git repository.");
    const request: ReviewRequest = {};
    if (active()) pi.events.emit(REVIEW_CONTEXT, request);
    if (active() && !request.resolve) throw new Error("Odoo task requires the matching review gate. Install both extensions and /reload.");
    const review = request.resolve?.(addon, cwd);
    const base = review?.base ?? git(root, ["rev-parse", "HEAD"])?.trim();
    if (!base || git(root, ["merge-base", "--is-ancestor", base, "HEAD"]) === undefined) {
      throw new Error("Addon repository must contain the task base or a valid HEAD.");
    }
    return { addon, module, database: "test_" + module, root, base, review };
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
    promptSnippet: "Static checks after edits or full verification for review",
    promptGuidelines: ["Run odoo_verify with addon after edits. For review add database=test_<module> and visual=true for UI changes."],
    exposure: "direct",
    description: "After edits pass addon alone for static checks. For review pass database=test_<module> for a fresh install, scoped lint, populated upgrade and all addon tests. Only a full run accepts port or visual=true and supplies review evidence. For UI changes inspect each returned screenshot with describe_screenshot. Stop odoo_server first.",
    executionMode: "sequential",
    parameters: Type.Object({
      addon,
      addons_path,
      database: Type.Optional(Type.String({ pattern: "^test_[a-z_][a-z0-9_]{0,57}$" })),
      port,
      visual: Type.Optional(Type.Boolean({ description: "Require UI screenshots in a full run." })),
    }, {
      additionalProperties: false,
      dependencies: { port: ["database"], visual: when("visual", true, { required: ["database"] }) },
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const { addon, module, database, root, base, review } = target(params.addon, ctx.cwd);
      const full = params.database !== undefined;
      if (full && params.database !== database) throw new Error("Expected test_* database " + database);
      if (!full && (params.port || params.visual)) throw new Error("Pass database for UI or port options.");
      const roots = review?.roots ?? new Set<string>();
      roots.add(root);
      const before = verificationScope(roots, base);
      if (!before.addons.has(addon)) throw new Error("No changed addon at " + addon);
      const argv = [...launch(addon, ctx.cwd, params.addons_path), helper("check_addon.py"), addon, "--base", base];
      if (full && servers.has(database)) throw new Error("Stop odoo_server before verification.");
      if (full) {
        review?.invalidate();
        argv.push("--database", database, "--logs", logs);
        if (params.port) argv.push("--port", String(params.port));
        if (params.visual) argv.push("--visual");
      }
      onUpdate?.(text("Checking " + module));
      try {
        const report = JSON.parse(await run(argv, signal)) as {
          module: string; checks: string[]; screenshots: string[]; log?: string;
        };
        if (report.module !== module || !report.checks?.length || !Array.isArray(report.screenshots) ||
            (full && !report.log) || (params.visual && !report.screenshots.length)) {
          throw new Error("Incomplete verification result for " + module);
        }
        if (before.digest !== verificationScope(roots, base).digest) throw new Error("Files changed during verification. Rerun.");
        if (full) review?.record(before.digest, { screenshots: report.screenshots });
        const summary = report.checks.join(", ");
        return text([module + " " + summary, report.log, ...report.screenshots].filter(Boolean).join("\n"));
      } catch (error) {
        signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        if (full) review?.record(before.digest, { reason });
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
                     options: Record<string, TSchema>, dependencies: Record<string, object> = {}) {
    pi.registerTool({
      name, label, promptSnippet: label, promptGuidelines: [`Use ${name} ${scenario}`],
      description, exposure: "direct", executionMode: "sequential",
      parameters: parameters(name, options, dependencies),
      async execute(_id, params, signal, _update, ctx) {
        const { addon: value, addons_path, ...input } = params as { addon: string; addons_path?: string[]; [field: string]: unknown };
        const action = String(input.action);
        if (name === "odoo_populate" && action === "duplicate" && Array.isArray(input.factors) &&
            input.factors.length > (Array.isArray(input.models) ? input.models.length : 1)) {
          throw new Error("Supply at most one factor per model. The last factor repeats.");
        }
        const source = name === "odoo_source";
        const { addon, database, review, base } = target(value, ctx.cwd, source && action === "scaffold");
        if (source && jsActions.some(a => a === action)) input.base = base;
        if (name === "odoo_test" && typeof input.screencasts === "string") {
          input.screencasts = path.resolve(ctx.cwd, input.screencasts);
        }
        const server = servers.get(database);
        const args = [...launch(addon, ctx.cwd, addons_path), helper("operations.py"), name, addon, logs, JSON.stringify(input)];
        if (name === "odoo_server") {
          if (action === "stop") {
            if (Object.keys(input).length !== 1) throw new Error("Pass only addon and action when stopping.");
            if (!server) throw new Error("No server owned by this session for " + database);
            await stop(server);
            return text(database + " stopped");
          }
          if (action !== "start") throw new Error("Unknown server action.");
          if (server) throw new Error("Stop this session's server first.");
          review?.invalidate();
          return text(await start(database, args, signal));
        }
        if (server && !source && name !== "odoo_i18n") throw new Error("Stop odoo_server first.");
        const disposable = name === "odoo_module" && ["uninstall", "force-demo"].includes(action) &&
          input.disposable !== false && !input.dry_run;
        if (name === "odoo_shell" || name === "odoo_populate" ||
            (name === "odoo_i18n" && action !== "export") ||
            (name === "odoo_module" && !disposable && !input.dry_run && !["status", "list"].includes(action)) ||
            (name === "odoo_test" && ["install", "upgrade"].includes(String(input.mode))) ||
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

  const preview = only("action", "dry_run", "outdated");
  operation("odoo_module", "Inspect, install or change an addon on its QA database",
    "with addon and action=status before setup. Omit every lifecycle field for status and list, even false.", [
    'Check the baseline with {"addon":"addons/loan","action":"status"}. Use list for installed and pending modules. Both take no lifecycle fields.',
    "Use install for a baseline. Only a fresh database accepts with_demo=true. Use upgrade after edits. Reserve reinit for debugging noupdate data and dependents. It skips migrations.",
    "For install, upgrade or reinit, use skip_auto_install to expose dependencies or load_language for locales. On upgrade use i18n_overwrite to replace terms and pre_upgrade_scripts for trusted addon-relative Python files.",
    "On an existing database preview install, upgrade or uninstall with dry_run=true. For upgrade only, outdated=true selects a newer version. Use these flags alone or together, omitting server options and disposable.",
    "Use uninstall to test removal or force-demo to load database-wide demo data. Both use a disposable install by default. Set disposable=false only to change the populated QA database.",
  ].join("\n"), {
    with_demo: Type.Optional(Type.Boolean()), skip_auto_install: Type.Optional(Type.Boolean()),
    load_language: Type.Optional(many(language)), i18n_overwrite: Type.Optional(Type.Boolean()),
    pre_upgrade_scripts: Type.Optional(many(Type.String({ pattern: "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^,]+\\.py$" }))),
    dry_run: Type.Optional(Type.Boolean()), outdated: Type.Optional(Type.Boolean()),
    disposable: Type.Optional(Type.Boolean()),
  }, {
    dry_run: when("dry_run", true, preview),
    outdated: when("outdated", true, preview),
  });

  const testOptions = ["mode", "port", "debug", "screencasts"];
  operation("odoo_test", "Run Python, HTTP, browser, Hoot or standalone addon tests",
    "for focused reruns. Choose a Python selector, selector=hoot, file or test_tags. For mode=standalone add only an optional tag.", [
    "Omit filters for the standard addon suite. Default mode run uses the installed schema. Choose upgrade after data changes or install for a new database.",
    "For Python use selector=Class or Class.test_method and optional tag (standard by default, * includes nonstandard tests). A tag alone filters the addon. For JS use selector=hoot without tag.",
    "Alternatively use file under tests/ or test_tags alone. Pass one native spec per entry, e.g. [':TestLoan.test_confirm','-slow']. Odoo syntax is [-][tag][/module][:class][.method][[params]]. Only the task addon is allowed.",
    "For browser or Hoot tests use Chromium and websocket-client. Pass a screencasts directory for recordings (ffmpeg for video).",
    "For module-changing @standalone functions on a disposable install use mode=standalone with only an optional tag. Omit selector, file, test_tags, port, screencasts and debug.",
  ].join("\n"), {
    selector: Type.Optional(Type.String({ pattern: "^[A-Za-z_]\\w*(\\.test\\w*)?$" })),
    tag: Type.Optional(Type.String({ pattern: "\\S", description: "Python tag (word or *) or standalone tag." })),
    mode: Type.Optional(StringEnum(["run", "upgrade", "install", "standalone"] as const)),
    file: Type.Optional(Type.String({ pattern: "^tests/(?:\\w+/)*\\w+\\.py$" })),
    test_tags: Type.Optional(many(Type.String({
      minLength: 1, pattern: "^[+-]?(?:\\*|\\w*)(?:/\\w+)?(?::\\w*)?(?:\\.\\w*)?(?:\\[[^\\[\\]\\\\\\r\\n]+\\])?$",
    }))),
    screencasts: Type.Optional(Type.String({ minLength: 1, description: "Directory for native Odoo screencasts." })), port, debug,
  }, {
    file: only(...testOptions, "file"),
    test_tags: only(...testOptions, "test_tags"),
    mode: when("mode", "standalone", only("mode", "tag")),
    tag: {
      ...when("mode", "standalone", {}),
      else: { properties: { tag: { pattern: "^(?:\\*|\\w+)$" }, selector: { not: { const: "hoot" } } } },
    },
  });

  operation("odoo_shell", "Execute Odoo ORM operations in a Python shell on the addon’s QA database",
    "with multiline Python in code to exercise the full ORM, prepare fixtures or test access as user. Print results.", [
    "Execute Odoo ORM operations using the full Python ORM API. Each call runs code in a fresh odoo-bin shell on the installed addon. Omit action. Print the values you need.",
    "env is the Odoo environment and self is env.user. Use env['model'] or env.ref(xmlid) for recordsets, call business methods and import Command from odoo.fields for x2many updates.",
    "The default is superuser. Pass a non-superuser res.users XML ID in user to check access. Pending changes roll back on exit. Use env.cr.commit() only for intended fixtures. The shell is unsandboxed. Use trusted code within the task database and avoid file changes or external effects.",
    "https://www.odoo.com/documentation/20.0/developer/reference/backend/orm.html",
  ].join("\n"), {
    code: Type.String({ pattern: "^(?![\\s\\S]*\\u0000)[\\s\\S]*\\S", maxLength: 32000, description: "Multiline Python, e.g. print(env['res.partner'].search([], limit=2).mapped('name'))" }),
    user: actor, debug,
  });

  operation("odoo_db", "Manage or neutralize the addon's QA database",
    "to initialize or restore QA data. Preview neutralize with stdout=true before applying SQL.", [
    "Use init on an absent database for a fresh base. Dump a ZIP with filestore by default. Set no_filestore=true for a smaller ZIP or use format=dump alone for raw pg_dump output.",
    "Use load on an absent database with archive set to the trusted ZIP path returned by this addon's dump. Add neutralize for integration cleanup or move to preserve the UUID.",
    "For an existing database inspect SQL with action=neutralize and stdout=true. Omit stdout to apply it. Check remaining integrations. Use drop alone only for cleanup after review.",
  ].join("\n"), {
    language: Type.Optional(language), country: Type.Optional(Type.String({ pattern: "^[A-Z]{2}$" })),
    with_demo: Type.Optional(Type.Boolean()), format: Type.Optional(StringEnum(["zip", "dump"] as const)),
    no_filestore: Type.Optional(Type.Boolean()), archive: Type.Optional(Type.String({ pattern: "\\.zip$" })),
    neutralize: Type.Optional(Type.Boolean()), move: Type.Optional(Type.Boolean()), stdout: Type.Optional(Type.Boolean()),
  }, {
    no_filestore: when("no_filestore", true, { properties: { format: { const: "zip" } } }),
  });

  operation("odoo_populate", "Generate, resume or duplicate QA fixtures",
    "for volume tests. Use prepare if populate is missing or needs a rescan. Use duplicate for existing records.", [
    "Use prepare alone to install populate or rescan blueprints after changes. For generate supply blueprint by name or XML ID. fake.* requires Faker. Choose seed for repeatability, scale for record counts and jobs for parallelism (integer or auto).",
    "Use resume for an interrupted run. Omit session for the latest or supply its ID. Stored settings apply. Only generate and resume support profile.",
    "Use duplicate independently of populate. Supply models and factors as single values or lists. Use at most one factor per model. The last repeats and 2 adds two copies. Set sep to separate text suffixes.",
  ].join("\n"), {
    blueprint: Type.Optional(Type.String({ pattern: "\\S" })), seed: Type.Optional(Type.Integer()),
    scale: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    jobs: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("auto")])),
    session: Type.Optional(Type.Integer({ minimum: 1 })), profile: Type.Optional(Type.Boolean()),
    models: Type.Optional(many(model)), factors: Type.Optional(many(Type.Integer({ minimum: 1 }))),
    sep: Type.Optional(Type.String({ minLength: 1, maxLength: 1 })),
  });

  const csvLanguage = Type.String({ pattern: "^(?!pot$)" });
  operation("odoo_i18n", "Activate languages, import catalogs or export addon terms",
    "for translation QA. Export before catalog edits and check shipped terms separately on install and upgrade.", [
    "Use loadlang with language to activate one or more locales. Export terms to logs with language for PO or omit language for a POT template. Lists produce one export per locale. CSV requires a real language. TGZ also supports templates.",
    "Use import for targeted QA with one active language string and file set to one or more addon-relative i18n/*.po or .csv paths. Set overwrite=true only to replace existing terms.",
  ].join("\n"), {
    language: Type.Optional(many(language)), file: Type.Optional(many(catalog)),
    overwrite: Type.Optional(Type.Boolean()), format: Type.Optional(StringEnum(["po", "pot", "csv", "tgz"] as const)),
  }, {
    file: { properties: { language: { type: "string" } } },
    format: when("format", "csv", { required: ["language"], properties: { language: many(csvLanguage) } }),
  });

  operation("odoo_source", "Scaffold, count lines, migrate or check addon source",
    "to count lines or preview scaffolds, upgrade_code migrations and JS changes before editing.", [
    "Use scaffold at an unused addon path with the default or theme template. Use cloc for a baseline, paths for addon-relative directories and verbose for per-file counts.",
    "For upgrade_code choose exactly one Community script filename or from with optional to for an inclusive version range. Use glob to filter files and dry_run to list changes.",
    "For JS pass only the action and addon. Use lint-diff or format-diff since the task base, lint-all or format-all for addon JS, format-staged for the Git index. Inspect private previews and apply selected edits with edit/write.",
  ].join("\n"), {
    verbose: Type.Optional(Type.Boolean()), template: Type.Optional(StringEnum(["default", "theme"] as const)),
    paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    script: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_.-]+\\.py$" })),
    from: Type.Optional(version), to: Type.Optional(version),
    glob: Type.Optional(Type.String({ pattern: "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))(?=.*[^./]).+" })), dry_run: Type.Optional(Type.Boolean()),
  }, {
    to: ["from"],
  });

  operation("odoo_server", "Start or stop a local QA server",
    "for interactive diagnosis. Stop it before shell calls, tests, database changes or full verification.", [
    "Use action=start on the installed addon and open the returned loopback URL. Omit port to try Odoo's default first. For scheduled jobs set max_cron_threads=0 to pause them.",
    "Use dev for access traces, replica simulation, QWeb debugging or reload. reload and all need inotify or watchdog. Avoid xml and all when checking translations.",
    "To release this session's server pass the same addon and action=stop. Omit port, debug, dev and max_cron_threads.",
  ].join("\n"), {
    port, debug,
    max_cron_threads: Type.Optional(Type.Integer({ minimum: 0 })),
    dev: Type.Optional(Type.Array(StringEnum(["access", "qweb", "reload", "xml", "replica", "all"] as const), { minItems: 1 })),
  });
}
