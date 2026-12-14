/** Typed operations only. Pi passes argv directly, never a shell command. */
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
const name = Type.String({ pattern: "^[a-zA-Z_][a-zA-Z0-9_]*$" });
const model = Type.String({ pattern: "^[a-z][a-z0-9_.]*$" });
const identifier = Type.String({ minLength: 1, maxLength: 120, pattern: "^[A-Za-z0-9_][A-Za-z0-9_.@-]*$" });
const fields = Type.Array(name, { minItems: 1, maxItems: 20 });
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
    description: "Omit database for static checks. Pass the populated test_<module> for fresh install, scoped lint, upgrade, suite and web checks. Only a full run during review supplies evidence.",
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

  function operation(name: string, label: string, description: string, options: Record<string, TSchema>) {
    pi.registerTool({
      name, label, promptSnippet: label, description, executionMode: "sequential",
      parameters: Type.Object({ addon, ...options }, { additionalProperties: false }),
      async execute(_id, params, signal, _update, ctx) {
        const { addon: value, ...input } = params as { addon: string; [field: string]: unknown };
        const { addon, database, review } = target(value, ctx.cwd, name === "odoo_source" && input.action === "scaffold");
        const args = [...env, helper("operations.py"), name, addon, config, logs, JSON.stringify(input)];
        const server = servers.get(database);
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
        if (server && ["odoo_module", "odoo_db", "odoo_test"].includes(name)) throw new Error("Stop odoo_server first.");
        if (name === "odoo_data" || (name === "odoo_shell" && input.action === "create") ||
            (name === "odoo_i18n" && input.action !== "export") ||
            (name === "odoo_module" && ["install", "upgrade"].includes(String(input.action))) ||
            (name === "odoo_test" && input.mode && input.mode !== "run") ||
            (name === "odoo_db" && input.action !== "dump")) review?.invalidate();
        try {
          return text(await run(args, signal));
        } catch (error) {
          // A passing focused replay can confirm an outcome after the suite.
          // A failing one must never leave a green review behind.
          if (name === "odoo_test") review?.invalidate();
          throw error;
        }
      },
    });
  }

  operation("odoo_module", "Prepare or inspect a test addon", "Install without demo once. Upgrade for stored fields, XML or schema changes. Preview dependency changes without applying them. Status checks installation and PostgreSQL extensions.", {
    action: StringEnum(["status", "install", "upgrade", "preview-install", "preview-upgrade", "preview-uninstall"] as const),
  });
  operation("odoo_test", "Rerun a focused Odoo test", "Reproduce a failure or check a fix. Select one Python class, Class.test_method or hoot for this addon's JS tests. Never replaces final verification.", {
    selector: Type.String({ pattern: "^(hoot|[A-Za-z_]\\w*(\\.test\\w*)?)$" }),
    mode: Type.Optional(StringEnum(["run", "upgrade", "install"] as const, { description: "Default run on installed code. Upgrade for schema or data changes, install on a fresh DB." })),
    port,
  });
  operation("odoo_shell", "Inspect ORM records or create fixtures", "Use an actor's XML ID for access checks. Read requires fields, count accepts a domain, create commits one fixture from values. Default actor is base.user_admin.", {
    action: StringEnum(["read", "count", "create"] as const), model,
    user: Type.Optional(Type.String({ pattern: "^[a-z_][a-z0-9_]*\\.[a-zA-Z0-9_.-]+$" })),
    domain: Type.Optional(Type.Array(Type.Union([
      StringEnum(["&", "|", "!"] as const), Type.Array(Type.Unknown(), { minItems: 3, maxItems: 3 }),
    ]), { maxItems: 40, description: "JSON domain of [field, operator, value] conditions and prefix operators." })),
    fields: Type.Optional(fields),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Default 5" })),
    values: Type.Optional(Type.Object({}, { minProperties: 1, additionalProperties: true, description: "Field values for one new fixture." })),
  });
  operation("odoo_db", "Manage the addon's test database", "Initialize an empty Odoo instance, dump a ZIP with filestore, or drop only this addon's QA database after review.", {
    action: StringEnum(["init", "dump", "drop"] as const),
  });
  operation("odoo_data", "Prepare volume or isolation tests", "Populate from an installed blueprint, duplicate records of one model by an explicit factor, or neutralize the test database.", {
    action: StringEnum(["populate", "duplicate", "neutralize"] as const),
    blueprint: Type.Optional(identifier), seed: Type.Optional(Type.Integer({ minimum: 0 })),
    model: Type.Optional(model), factor: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  });
  operation("odoo_i18n", "Load a language or check translations", "Load a language, import an addon-relative i18n/*.po file, or export this addon's PO to logs. Omit language only for POT export.", {
    action: StringEnum(["loadlang", "import", "export"] as const),
    language: Type.Optional(Type.String({ pattern: "^[a-z]{2,3}([_@][A-Za-z0-9]+)*$" })),
    file: Type.Optional(Type.String({ pattern: "^i18n/[A-Za-z0-9_@.-]+\\.po$" })),
  });
  operation("odoo_source", "Preview scaffolding, migrations or count lines", "Scaffold an unused addon path or run one upgrade_code script on a private copy. Review the generated files and apply desired changes with edit/write. cloc counts the actual addon.", {
    action: StringEnum(["scaffold", "upgrade_code", "cloc"] as const),
    script: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_.-]+\\.py$", description: "Exact script filename under Community odoo/upgrade_code/. Required for upgrade_code." })),
  });
  operation("odoo_server", "Start or stop a local QA server", "For interactive browser diagnosis only. Starts on loopback for this addon. Stop before testing or upgrading. Only this session's server can be stopped.", {
    action: StringEnum(["start", "stop"] as const), port,
  });
}
