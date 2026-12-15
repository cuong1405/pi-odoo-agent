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
const port = Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "Free HTTP port. Defaults to automatic selection." }));
const model = Type.String({ pattern: "^[a-z][a-z0-9_.]*$" });
const actor = Type.Optional(Type.String({ pattern: "^[a-z_][a-z0-9_]*\\.[a-zA-Z0-9_.-]+$", description: "Non-superuser res.users XML ID to select an actor." }));
const identifier = Type.String({ minLength: 1, maxLength: 120, pattern: "^[A-Za-z0-9_][A-Za-z0-9_.@-]*$" });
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
  const config = path.join(workspace, "config/odoo.conf");
  const env = ["PYTHONPATH=" + checkout, python, "-B"];

  function target(value: string, cwd: string, scaffold = false) {
    const absolute = path.resolve(cwd, value.replace(/^@/, "").replace(/^~\//, os.homedir() + "/"));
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
    description: "After edits pass addon alone for static checks. For review add database=test_<module> for fresh install, scoped lint, upgrade and all addon tests. Add visual=true for UI screenshots. Only this full run supplies review evidence.",
    executionMode: "sequential",
    parameters: Type.Object({
      addon,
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
      const argv = [...env, helper("check_addon.py"), addon, "--base", base];
      if (full && servers.has(database)) throw new Error("Stop odoo_server before verification.");
      if (full) {
        review?.invalidate();
        argv.push("--database", database, "--config", config, "--logs", logs);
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

  pi.registerTool({
    name: "odoo_web",
    label: "Maintain isolated Odoo check tools",
    promptSnippet: "Repair missing or stale verification tooling",
    description: "Refresh web config only, or rebuild missing or outdated ESLint and Pylint dependencies in a private Git directory. Use odoo_verify for actual checks.",
    parameters: Type.Object({ action: StringEnum(["refresh", "rebuild"] as const) }, { additionalProperties: false }),
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const result = await pi.exec("bash", [helper("setup_checks.sh"), String(params.action)], { cwd: checkout, signal, maxBuffer: 1024 * 1024 });
      signal?.throwIfAborted();
      if (result.code || result.killed || result.truncated) throw new Error(failure(result.stderr || result.stdout || "Setup failed."));
      return text("Odoo check tools " + params.action + " succeeded");
    },
  });

  const servers = new Map<string, ChildProcess>();
  const serverPorts = new WeakMap<ChildProcess, number>();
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
          serverPorts.set(child, port);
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

  function operation(name: string, label: string, description: string, options: Record<string, TSchema>) {
    pi.registerTool({
      name, label, promptSnippet: label, description, executionMode: "sequential",
      parameters: Type.Object({ addon, ...options }, { additionalProperties: false }),
      async execute(_id, params, signal, _update, ctx) {
        const { addon: value, ...input } = params as { addon: string; [field: string]: unknown };
        const { addon, database, review, base } = target(value, ctx.cwd, name === "odoo_scaffold");
        if (name === "odoo_js") input.base = base;
        const server = servers.get(database);
        if (name === "odoo_mailgate") {
          const port = server && serverPorts.get(server);
          if (!port) throw new Error("Start odoo_server for this addon before replaying mail.");
          input.port = port;
        }
        const args = [...env, helper("operations.py"), name, addon, config, logs, JSON.stringify(input)];
        if (name === "odoo_server") {
          if (input.action === "stop") {
            if (input.port !== undefined) throw new Error("Omit port when stopping.");
            if (!server) throw new Error("No server owned by this session for " + database);
            await stop(server);
            return text(database + " stopped");
          }
          if (server) throw new Error("Stop this session's server first.");
          review?.invalidate();
          return text(await start(database, args, signal));
        }
        const changesData = ["odoo_populate", "odoo_duplicate", "odoo_neutralize", "odoo_shell"].includes(name);
        if (server && (changesData || ["odoo_module", "odoo_db", "odoo_test", "odoo_lifecycle"].includes(name))) {
          throw new Error("Stop odoo_server first.");
        }
        if (changesData || name === "odoo_mailgate" ||
            (name === "odoo_i18n" && input.action !== "export") ||
            (name === "odoo_module" && ["install", "upgrade"].includes(String(input.action))) ||
            (name === "odoo_test" && input.mode && input.mode !== "run") ||
            (name === "odoo_db" && input.action !== "dump")) review?.invalidate();
        try {
          return text(await run(args, signal));
        } catch (error) {
          // A passing focused replay can confirm an outcome after the suite.
          // A failing one must never leave a green review behind.
          if (name === "odoo_test" || name === "odoo_lifecycle") review?.invalidate();
          throw error;
        }
      },
    });
  }

  operation("odoo_module", "Prepare or inspect a test addon", "Use status for the target or list for installed and pending modules. Install without demo once. Upgrade for stored fields, XML or schema changes. Preview dependency changes before applying them. Use odoo_lifecycle for removal tests.", {
    action: StringEnum(["status", "list", "install", "upgrade", "preview-install", "preview-upgrade", "preview-uninstall"] as const),
  });
  operation("odoo_lifecycle", "Test removal, reinstall, demo or standalone scripts", "Use cycle for install/remove/reinstall regressions, uninstall to isolate cleanup hooks, force-demo for demo data with dependencies, or standalone for imported @standalone functions in the addon. Each uses a fresh disposable install.", {
    action: StringEnum(["cycle", "uninstall", "standalone", "force-demo"] as const),
  });
  operation("odoo_js", "Lint or preview formatting for addon JavaScript", "Use lint-diff or format-diff for JS changed since the task base, lint-all or format-all for all addon JS, format-staged for the Git index. Runs on private copies. Inspect results and apply selected fixes with edit.", {
    action: StringEnum(["lint-diff", "format-diff", "lint-all", "format-all", "format-staged"] as const),
  });
  operation("odoo_test", "Rerun a focused Odoo test", "Reproduce a failure using selector Class, Class.test_method or hoot for addon JS. Use mode upgrade after schema changes, install on a fresh database or run on current code. Use odoo_verify for review.", {
    selector: Type.String({ pattern: "^(hoot|[A-Za-z_]\\w*(\\.test\\w*)?)$" }),
    mode: Type.Optional(StringEnum(["run", "upgrade", "install"] as const, { description: "Default run on installed code. Upgrade for schema or data changes, install on a fresh DB." })),
    port,
  });
  operation("odoo_shell", "Execute Odoo ORM operations in a Python shell on the addon’s QA database", [
    "Execute Odoo ORM operations with the full Python ORM API to reproduce a workflow, prepare upgrade fixtures, or compare permissions. Pass Python in code. Each call starts a fresh odoo-bin shell on the installed addon. Print results.",
    "env is the environment and self is env.user. Use env['model'] or env.ref(xmlid) for recordsets. Inspect fields_get and default_get, use search(domain), fetch, filtered, mapped, grouped and sorted.",
    "Call business methods, create, copy, write or unlink records. Import Command from odoo.fields for x2many relations. Use with_context and with_company for variants.",
    "Code starts as superuser. Pass user for access checks. Pending changes roll back on exit. Call env.cr.commit() only for intended fixtures. Trusted code only, no sandbox. Stay in the task DB and avoid file changes or external effects.",
    "https://www.odoo.com/documentation/20.0/developer/reference/backend/orm.html",
  ].join("\n"), {
    code: Type.String({ minLength: 1, maxLength: 32000, description: "Multiline Python. Example: partners = env['res.partner'].search([], limit=2)\nprint(partners.mapped('name'))" }),
    user: actor,
  });
  operation("odoo_db", "Manage the addon's test database", "Init an empty instance, dump a ZIP with filestore, load a trusted ZIP from this addon's earlier dump into an absent database, or drop after review.", {
    action: StringEnum(["init", "dump", "load", "drop"] as const),
    archive: Type.Optional(Type.String({ description: "For load only, exact backup path returned by dump." })),
  });
  operation("odoo_populate", "Generate reproducible fixtures from a populate blueprint", "For performance or scale tests pass a blueprint XML ID or name and optional seed. Requires the populate addon and blueprint already installed in the task database.", {
    blueprint: identifier, seed: Type.Optional(Type.Integer({ minimum: 0 })),
  });
  operation("odoo_plot_distributions", "Compare sample distributions before designing a populate blueprint", "Pass the addon to render Community's plot_distributions.py headlessly. Inspect the returned WebP when choosing a synthetic data distribution. No database changes.", {});
  operation("odoo_duplicate", "Multiply existing model records for volume tests", "When representative records already exist, pass model and factor. A factor of 2 adds two copies per record in the task database. Dump first if you need a baseline.", {
    model, factor: Type.Integer({ minimum: 1, maximum: 100 }),
  });
  operation("odoo_neutralize", "Apply module neutralization SQL before integration tests", "Pass the installed addon to neutralize its task database before testing outgoing integrations. Runs the installed modules' data/neutralize.sql files. Inspect them for side effects and remaining integrations.", {});
  operation("odoo_mailgate", "Replay incoming email for an addon alias", "For mail.thread routing tests, configure an alias and isolate outgoing mail in QA. Start odoo_server, then pass a synthetic RFC 5322 message with From, To, a unique Message-ID, Subject, a blank line and body. Runs odoo-mailgate.py against this session's loopback server with the default QA administrator credentials. May create records or trigger notifications. Stop the server and check the affected thread with odoo_shell.", {
    message: Type.String({ minLength: 1, maxLength: 32000 }),
  });
  operation("odoo_i18n", "Load a language or check translations", "Use loadlang with language before testing a locale. Use import with language and file i18n/<locale>.po to test translations. Export with language for PO or omit it for a POT template in logs.", {
    action: StringEnum(["loadlang", "import", "export"] as const),
    language: Type.Optional(Type.String({ pattern: "^[a-z]{2,3}([_@][A-Za-z0-9]+)*$" })),
    file: Type.Optional(Type.String({ pattern: "^i18n/[A-Za-z0-9_@.-]+\\.po$" })),
  });
  operation("odoo_cloc", "Measure the size of one addon", "For a code-size baseline or a comparison after refactoring, pass the existing addon directory. Returns Odoo line, code and other totals.", {});
  operation("odoo_scaffold", "Preview a new addon skeleton", "When starting an addon, pass an unused addon path in the target Git repository. Use template theme for website themes. Review the generated files and apply selected content with write.", {
    template: Type.Optional(StringEnum(["default", "theme"] as const)),
  });
  operation("odoo_upgrade_code", "Preview one Community migration on an addon copy", "For version upgrades pass the exact script filename. Use owl3-migration.py for Owl components, 19.4-00-ir-access.py for access rules or 20.0-00-search-date-filters.py for date filters. Review the preview and apply selected edits with edit/write.", {
    script: Type.String({ pattern: "^[A-Za-z0-9_.-]+\\.py$", description: "Filename under Community odoo/upgrade_code/." }),
  });
  operation("odoo_server", "Start or stop a local QA server", "For interactive browser diagnosis call start and open the returned loopback URL. Omit port for automatic selection. Call stop for the same addon before shell, test, upgrade or verification.", {
    action: StringEnum(["start", "stop"] as const), port,
  });
}
