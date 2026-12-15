/** Pi passes argv directly. Only odoo_shell accepts Python, via Odoo's stdin. */
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync, existsSync } from "node:fs";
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
const jsActions = ["lint-diff", "format-diff", "lint-all", "format-all", "format-staged"] as const;
const helper = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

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
    description: "Omit database for static checks. For review add database=test_<module> for fresh install, scoped lint, upgrade and all addon tests. Add visual=true for UI screenshots. Only a full run supplies review evidence.",
    executionMode: "sequential",
    parameters: Type.Object({
      addon,
      addons_path,
      database: Type.Optional(Type.String({ pattern: "^test_[a-z_][a-z0-9_]{0,57}$" })),
      port,
      visual: Type.Optional(Type.Boolean({ description: "Require UI screenshots in a full run." })),
    }, { additionalProperties: false }),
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

  function operation(name: string, label: string, scenario: string, description: string, options: Record<string, TSchema>) {
    pi.registerTool({
      name, label, promptSnippet: label, promptGuidelines: [`Use ${name} ${scenario}`],
      description, exposure: "direct", executionMode: "sequential",
      parameters: Type.Object({ addon, addons_path, ...options }, { additionalProperties: false }),
      async execute(_id, params, signal, _update, ctx) {
        const { addon: value, addons_path, ...input } = params as { addon: string; addons_path?: string[]; [field: string]: unknown };
        const action = String(input.action);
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

  operation("odoo_module", "Inspect, install or change an addon on its QA database",
    "with status before setup, install for a baseline and upgrade after schema or data changes.", [
    "Use status for the addon or list for installed and pending modules. Use dry_run for install, upgrade or uninstall. Use outdated to upgrade only a newer version.",
    "On a fresh install, set with_demo=true for demo data. Odoo 20 defaults to no demo. For install, upgrade or reinit, use skip_auto_install to expose hidden dependencies or load_language for locale codes. Upgrade accepts i18n_overwrite to replace terms and pre_upgrade_scripts for trusted addon-relative Python scripts before base loads. Omit dry_run and outdated with these server options.",
    "Use reinit only for debugging. It reloads noupdate data and dependents without upgrade scripts. Always test a normal populated upgrade separately.",
    "Use uninstall or force-demo on a disposable install to check removal or demo loading. Set disposable=false only for an intended uninstall or force-demo on the populated task database.",
  ].join("\n"), {
    action: StringEnum(["status", "list", "install", "upgrade", "reinit", "uninstall", "force-demo"] as const),
    with_demo: Type.Optional(Type.Boolean()), skip_auto_install: Type.Optional(Type.Boolean()),
    load_language: Type.Optional(many(language)), i18n_overwrite: Type.Optional(Type.Boolean()),
    pre_upgrade_scripts: Type.Optional(many(Type.String({ minLength: 1 }))),
    dry_run: Type.Optional(Type.Boolean()), outdated: Type.Optional(Type.Boolean()),
    disposable: Type.Optional(Type.Boolean()),
  });
  operation("odoo_test", "Run Python, HTTP, browser, Hoot or standalone addon tests",
    "to reproduce failures with selector=Class.test_method, a tests/ file or selector=hoot for JS.", [
    "Omit filters for the standard addon suite. Choose selector (Class, Class.test_method or hoot), file, or test_tags. For Python cases tag defaults to standard, * includes nonstandard cases.",
    "For native test_tags pass one spec per list entry, e.g. [':TestLoan.test_confirm','-slow']. Odoo syntax is [-][tag][/module][:class][.method][[params]]. The tool scopes each entry to this addon.",
    "Run against the installed schema, use mode upgrade after data changes or install for a new DB. Use mode standalone with only an optional tag for @standalone functions on a disposable install.",
    "Browser and Hoot tests need Chromium and websocket-client. For browser debugging, pass a directory in screencasts (ffmpeg for video). Recording is off by default.",
  ].join("\n"), {
    selector: Type.Optional(Type.String({ pattern: "^(hoot|[A-Za-z_]\\w*(\\.test\\w*)?)$" })),
    tag: Type.Optional(Type.String({ minLength: 1, description: "Single tag. For Python cases use a word or *." })),
    mode: Type.Optional(StringEnum(["run", "upgrade", "install", "standalone"] as const)),
    file: Type.Optional(Type.String({ pattern: "^tests/(?:\\w+/)*\\w+\\.py$" })),
    test_tags: Type.Optional(many(Type.String({ minLength: 1 }))),
    screencasts: Type.Optional(Type.String({ minLength: 1, description: "Directory for native Odoo screencasts." })), port, debug,
  });
  operation("odoo_shell", "Execute Odoo ORM operations in a Python shell on the addon’s QA database",
    "with multiline Python code for ORM workflows and fixtures. Pass user for access checks and print results.", [
    "Execute Odoo ORM operations with the full Python ORM API to reproduce a workflow, prepare upgrade fixtures, or compare permissions. Pass Python in code. Each call starts a fresh odoo-bin shell on the installed addon. Print results.",
    "env is the environment and self is env.user. Use env['model'] or env.ref(xmlid) for recordsets. Inspect fields_get and default_get, use search(domain), fetch, filtered, mapped, grouped and sorted.",
    "Call business methods, create, copy, write or unlink records. Import Command from odoo.fields for x2many relations. Use with_context and with_company for variants.",
    "Code starts as superuser. Pass user for access checks. Pending changes roll back on exit. Call env.cr.commit() only for intended fixtures. Trusted code only, no sandbox. Stay in the task DB and avoid file changes or external effects.",
    "https://www.odoo.com/documentation/20.0/developer/reference/backend/orm.html",
  ].join("\n"), {
    code: Type.String({ minLength: 1, maxLength: 32000, description: "Multiline Python. Example: partners = env['res.partner'].search([], limit=2)\nprint(partners.mapped('name'))" }),
    user: actor, debug,
  });
  operation("odoo_db", "Manage or neutralize the addon's QA database",
    "to initialize or restore QA data. Preview neutralize with stdout=true before applying SQL.", [
    "Use init for a fresh base (optional language, country, with_demo). Dump a ZIP with filestore by default, no_filestore for a smaller ZIP, or format=dump for pg_dump only.",
    "Load a trusted ZIP from this addon's dump into an absent database. Pass archive, optionally neutralize or move (preserve UUID). For an existing DB use action neutralize with stdout=true to inspect installed modules' SQL, then omit stdout to apply. Check remaining integrations. Drop only after review.",
  ].join("\n"), {
    action: StringEnum(["init", "dump", "load", "neutralize", "drop"] as const),
    language: Type.Optional(language), country: Type.Optional(Type.String({ pattern: "^[A-Z]{2}$" })),
    with_demo: Type.Optional(Type.Boolean()), format: Type.Optional(StringEnum(["zip", "dump"] as const)),
    no_filestore: Type.Optional(Type.Boolean()), archive: Type.Optional(Type.String({ minLength: 1 })),
    neutralize: Type.Optional(Type.Boolean()), move: Type.Optional(Type.Boolean()), stdout: Type.Optional(Type.Boolean()),
  });
  operation("odoo_populate", "Generate, resume or duplicate QA fixtures",
    "for volume tests. Generate from a blueprint or duplicate existing models with explicit factors.", [
    "Use prepare to install the populate dependency or upgrade it to rescan blueprints in the QA DB. Use generate with a blueprint name or XML ID. fake.* requires Faker. Omit seed for random data or fix it for repeatability. Set scale for counts and jobs for parallelism (number or auto). Use resume for the latest unfinished session or pass session ID. Both support profile.",
    "Use duplicate for volume tests on existing records. Pass models and factors as single values or parallel lists. A factor of 2 adds two copies per record. The last factor repeats. Optional sep separates text suffixes.",
  ].join("\n"), {
    action: StringEnum(["prepare", "generate", "resume", "duplicate"] as const),
    blueprint: Type.Optional(Type.String({ minLength: 1 })), seed: Type.Optional(Type.Integer()),
    scale: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    jobs: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("auto")])),
    session: Type.Optional(Type.Integer({ minimum: 1 })), profile: Type.Optional(Type.Boolean()),
    models: Type.Optional(many(model)), factors: Type.Optional(many(Type.Integer({ minimum: 1 }))),
    sep: Type.Optional(Type.String({ minLength: 1, maxLength: 1 })),
  });
  operation("odoo_i18n", "Activate languages, import catalogs or export addon terms",
    "for translation QA. Export terms before catalog edits and check shipped translations on install and upgrade.",
    "Use loadlang with language before locale QA. Export to logs with language for PO or omit it for POT. Choose format for CSV or TGZ. Both actions accept a list of languages. Import with one language and file (one or more i18n/*.po or .csv paths). Only set overwrite to replace existing translations.", {
    action: StringEnum(["loadlang", "import", "export"] as const),
    language: Type.Optional(many(language)), file: Type.Optional(many(catalog)),
    overwrite: Type.Optional(Type.Boolean()), format: Type.Optional(StringEnum(["po", "pot", "csv", "tgz"] as const)),
  });
  operation("odoo_source", "Scaffold, count lines, migrate or check addon source",
    "to preview scaffolds, upgrade_code migrations and JS changes. Inspect previews before applying edits.", [
    "Use scaffold at an unused addon path (default or theme template). Use cloc for a baseline, optional paths for addon subdirectories and verbose for per-file counts.",
    "For upgrade_code choose one Community migration script filename (e.g. owl3-migration.py), or from and optional to for an inclusive version range. Optionally filter with glob (e.g. **/*.xml) or set dry_run to list changes.",
    "For JS use lint-diff or format-diff since the task base, lint-all or format-all for addon JS, format-staged for the Git index. Inspect private previews and apply selected changes with edit/write.",
  ].join("\n"), {
    action: StringEnum(["cloc", "scaffold", "upgrade_code", ...jsActions] as const),
    verbose: Type.Optional(Type.Boolean()), template: Type.Optional(StringEnum(["default", "theme"] as const)),
    paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    script: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_.-]+\\.py$" })),
    from: Type.Optional(version), to: Type.Optional(version),
    glob: Type.Optional(Type.String({ minLength: 1 })), dry_run: Type.Optional(Type.Boolean()),
  });
  operation("odoo_server", "Start or stop a local QA server",
    "for interactive QA. Stop it before shell calls, tests, database changes or verification.",
    "Start with action=start and open the returned loopback URL. Omit port to try Odoo's default first. Use dev for access traces, replica simulation, QWeb debugging or reload. reload and all need inotify or watchdog. Avoid xml and all when checking translations. Use action=stop with addon alone to release the server.", {
    action: StringEnum(["start", "stop"] as const), port, debug,
    max_cron_threads: Type.Optional(Type.Integer({ minimum: 0, description: "On start, set 0 to pause scheduled jobs for manual QA or specify the number of cron threads." })),
    dev: Type.Optional(Type.Array(StringEnum(["access", "qweb", "reload", "xml", "replica", "all"] as const), { minItems: 1 })),
  });
}
