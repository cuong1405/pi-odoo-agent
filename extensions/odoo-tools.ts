/** Read-only discovery. Never execute a candidate script to learn its purpose. */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, isToolCallEventType, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const checkout = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/odoo/skills")));
const python = path.resolve(checkout, "../.venv/bin/python");
const lintRoot = "odoo/addons/test_lint/tests/";
const packageFile = "addons/web/tooling/_package.json";
const kinds = ["cli", "shell", "script", "lint", "npm", "config", "upgrade", "library", "python"] as const;
type Kind = typeof kinds[number];
type Item = { kind: Kind; file: string; label: string };
const kindSchema = Type.Unsafe<Kind>(StringEnum(kinds, { description: "python includes every tracked .py file." }));

async function run(pi: ExtensionAPI, command: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const result = await pi.exec(command, args, { cwd: checkout, signal, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
  signal?.throwIfAborted();
  if (args[0] === "grep" && result.code === 1 && !result.killed && !result.truncated) return "";
  if (result.code || result.killed || result.truncated || result.stderr.includes("Couldn't load")) {
    throw new Error("Odoo discovery failed for " + args.join(" ") + " in " + checkout + "\n" + result.stderr.slice(-800));
  }
  return result.stdout;
}

async function discover(pi: ExtensionAPI, signal?: AbortSignal) {
  const [tracked, candidates, cli] = await Promise.all([
    run(pi, "git", ["ls-files", "-z"], signal),
    run(pi, "git", ["grep", "-IlzE", "^#!.*(python|/sh|bash|dash|zsh|ksh|env sh|uv run)|^if __name__ *== *.__main__.|^def main\\("], signal),
    // Odoo loads its own internal and addon CLI registry here. Help is the only command called.
    run(pi, python, ["-B", "odoo-bin", "--addons-path=addons", "help"], signal),
  ]);
  const files = tracked.split("\0").filter(Boolean);
  const candidatesSet = new Set(candidates.split("\0"));
  const items: Item[] = [];
  const add = (kind: Kind, file: string, label = "") => items.push({ kind, file, label });
  const source = (file: string) => readFile(path.join(checkout, file), "utf8");
  const commands = files.filter(f => f.includes("/cli/") && f.endsWith(".py"));
  for (const [, name, description] of cli.matchAll(/^ +(\w+) +(.+)$/gm)) {
    add("cli", commands.find(f => f.endsWith("/cli/" + name + ".py")) ?? "odoo-bin", "odoo-bin " + name + " | " + description);
  }
  if (!items.length) throw new Error("No registered commands in odoo-bin help.");
  const pkg = JSON.parse(await source(packageFile));
  for (const [name, command] of Object.entries(pkg.scripts)) add("npm", packageFile, "npm run " + name + " | " + command);
  // List declared tests in imported files. The verification runner resolves actual cases via Odoo's loader.
  const imports = new Set((await source(lintRoot + "__init__.py")).match(/\btest_\w+/g));
  for (const file of files) {
    if (file.startsWith(lintRoot + "test_") && file.endsWith(".py") && imports.has(path.basename(file, ".py"))) {
      let cls = "";
      for (const line of (await source(file)).split("\n")) {
        const declaration = /^class (\w+)/.exec(line);
        if (declaration) cls = declaration[1];
        const method = /^    def (test\w*)\(/.exec(line);
        if (method && cls) add("lint", file, cls + "." + method[1]);
      }
    }
    if (/\.(?:sh|bash|ksh|zsh)$/.test(file)) add("shell", file);
    else if (candidatesSet.has(file) && !file.endsWith(".py")) {
      const first = (await source(file)).split("\n", 1)[0];
      if (/^#!.*\b(?:bash|sh|dash|ksh|zsh)\b/.test(first)) add("shell", file);
      else if (/^#!.*(?:python|uv run)/.test(first)) add("script", file);
    } else if (file.endsWith(".py")) {
      if (file.startsWith("odoo/upgrade_code/")) add("upgrade", file);
      else if (candidatesSet.has(file) || file.includes("/scripts/")) add("script", file);
      else if (/\/tools(?:\/|\.py$)/.test(file)) add("library", file);
      else add("python", file);
    } else if (file.endsWith(".rng") || file === "ruff.toml" || file.startsWith("addons/web/tooling/")) {
      add("config", file);
    }
  }
  return items;
}

function guidance(items: Item[], revision: string) {
  const available = kinds.filter(kind => items.some(item => item.kind === kind));
  return [
    "Odoo Community " + revision.slice(0, 12) + " indexed by odoo_tools. Search by operation or kind (" + available.join(", ") + "). Use source=true to find API definitions and usages.",
    "For interactive tools, inspect the prompts, choose answers from the requirements, applicable Odoo guidelines and source, and supply them via flags or stdin. Never ask the user for input or approval. Respect protected resources and never invent credentials.",
  ].join("\n");
}

const requirementsSkill = '<skill name="odoo-task-requirements"';
const logDir = path.resolve(process.env.ODOO_LOG_DIR || path.join(path.dirname(checkout), "log"));
const scratchDirs = ["/tmp", "/var/tmp", os.tmpdir(), logDir];
const scriptSuffix = /\.(?:pyw?|sh|bash|dash|zsh|ksh|[cm]?[jt]s|rb|pl|php)$/i;
const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|ruby|perl|php|bash|dash|sh|ksh|zsh)$/;

function scratchPath(file: string, cwd: string) {
  const target = file.replace(/^@/, "").replace(/^(?:~|\$HOME|\$\{HOME\})\//, os.homedir() + "/")
    .replace(/^\$(?:TMPDIR|\{TMPDIR\})\//, os.tmpdir() + "/");
  const absolute = path.resolve(cwd, target);
  return !absolute.startsWith(checkout + path.sep) && scratchDirs.some(dir => absolute.startsWith(dir + path.sep));
}

function startsTask(content: string | readonly { type: string; text?: string }[]) {
  const prompt = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
  return prompt?.startsWith(requirementsSkill) ?? false;
}

// Recognize common shell invocations without treating quoted search terms or
// arguments to native commands (including python odoo-bin shell) as scripts.
function customShellScript(command: string, cwd: string) {
  const tokens = command.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|<>()])+|<<<|<<|<|>>?|&&|\|\||[;&|()\n]/g) ?? [];
  let executable = "";
  let redirect = false;
  let piped = false;
  for (const token of tokens) {
    if (/^[;&|()\n]/.test(token)) {
      if (piped && interpreter.test(executable)) return true;
      piped = token === "|";
      executable = "";
      redirect = false;
      continue;
    }
    if (token === ">" || token === ">>") {
      redirect = true;
      continue;
    }
    const word = token.replace(/^(['"])(.*)\1$/s, "$2");
    if (redirect || executable === "tee") {
      if (scriptSuffix.test(word) && scratchPath(word, cwd)) return true;
      redirect = false;
      continue;
    }
    if (!executable) {
      if (/^\w+=/.test(word) || ["env", "exec", "command", "time"].includes(word)) continue;
      if (scriptSuffix.test(word) && scratchPath(word, cwd)) return true;
      executable = path.basename(word);
      continue;
    }
    if (!interpreter.test(executable)) continue;
    if (word === "-" || word.startsWith("<") || /^(-[a-zA-Z]*[ce]|--eval|--print)(=|$)/.test(word)) return true;
    if (executable === "node" && word === "-p") return true;
    if (word.startsWith("-")) continue;
    if (scratchPath(word, cwd)) return true;
    // The first positional argument selects a program. Its flags belong to it.
    executable = "program";
  }
  return piped && interpreter.test(executable);
}

export default function (pi: ExtensionAPI) {
  let cache: { revision: string; items: Item[] } | undefined;
  const inventory = async (signal?: AbortSignal, refresh = false) => {
    const revision = (await run(pi, "git", ["rev-parse", "HEAD"], signal)).trim();
    if (refresh || cache?.revision !== revision) cache = { revision, items: await discover(pi, signal) };
    return cache;
  };

  let active = false;
  let enabled = false;
  let searchedRevision: string | undefined;
  const reset = (_event: unknown, ctx: ExtensionContext) => {
    // Restore task scope outside the workspace on resume, but require fresh discovery.
    active = ctx.sessionManager.getBranch().some(entry => entry.type === "message" &&
      entry.message.role === "user" && startsTask(entry.message.content));
    enabled = false;
    searchedRevision = undefined;
  };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("before_agent_start", async (event, ctx) => {
    const { selectedTools, sections } = event.systemPromptOptions;
    enabled = selectedTools.includes("odoo_tools");
    if (!enabled) return;
    const relative = path.relative(path.dirname(checkout), ctx.cwd);
    const workspace = !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
    if (workspace || (event.messageType === "user" && startsTask(event.prompt))) active = true;
    if (!active) return;
    if (event.messageType === "user") searchedRevision = undefined;
    try {
      // Await discovery before the first model request, including a resumed review.
      // A stable section survives prompt rebuilding without appending chat messages.
      const { items, revision } = await inventory(ctx.signal);
      sections.odoo_tools = guidance(items, revision);
    } catch (error) {
      searchedRevision = undefined;
      ctx.signal?.throwIfAborted();
      const message = "Odoo tools unavailable. Retry odoo_tools with refresh=true. " + String(error).slice(0, 350);
      sections.odoo_tools = message;
      ctx.ui.notify(message, "warning");
    }
  });

  pi.on("message_start", ({ message }) => {
    // A steering message can start a new task inside an existing run.
    if (message.role !== "user") return;
    if (startsTask(message.content)) active = true;
    searchedRevision = undefined;
  });

  pi.on("tool_result", event => {
    if (event.toolName !== "odoo_tools" || event.isError || !active || !enabled) return;
    if (typeof event.input.query !== "string" || !event.input.query.trim()) return;
    const result = event.structuredContent;
    if (result && typeof result === "object" && "revision" in result && result.revision === cache?.revision) {
      searchedRevision = cache?.revision;
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (!active || !enabled || (searchedRevision && searchedRevision === cache?.revision)) return;
    if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
      if (!scratchPath(event.input.path, ctx.cwd)) return;
      if (!scriptSuffix.test(event.input.path) &&
          !(isToolCallEventType("write", event) && event.input.content.startsWith("#!"))) return;
    } else if (!isToolCallEventType("bash", event) || !customShellScript(event.input.command, ctx.cwd)) {
      return;
    }
    return {
      block: true,
      reason: "Search odoo_tools with a query for this operation first. Wait for the result, use the applicable Odoo command or API, and script only the remaining gap.",
    };
  });

  pi.registerTool({
    name: "odoo_tools",
    label: "Find Odoo tools",
    promptSnippet: "Find Odoo CLI commands, scripts, checks and Python helpers in the reference checkout",
    promptGuidelines: [
      "For Odoo work, use odoo_tools to find native commands, scripts and framework APIs. Check their help or source and use them whenever applicable.",
      "Before custom scripting for Odoo, complete an odoo_tools query for the operation. Reuse Odoo APIs for any remaining gap.",
    ],
    description: "Read-only search of tracked Community tools. Empty arguments show counts. Returns up to 50 hits or 12 KiB per page. Inspect script candidates before use.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      query: Type.Optional(Type.String({ maxLength: 240, description: "Space-separated literal terms in names, paths or commands." })),
      source: Type.Optional(Type.Boolean({ description: "Match all query terms in source contents instead, including framework helpers." })),
      kind: Type.Optional(kindSchema),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      refresh: Type.Optional(Type.Boolean({ description: "Rescan uncommitted changes to tracked files." })),
    }),
    outputSchema: Type.Object({
      revision: Type.String(), total: Type.Integer(), next: Type.Optional(Type.Integer()),
      counts: Type.Optional(Type.Record(Type.String(), Type.Integer())),
      items: Type.Array(Type.Object({ kind: kindSchema, file: Type.String(), label: Type.String() })),
    }),
    async execute(_id, params, signal) {
      const { items, revision } = await inventory(signal, params.refresh);
      const terms = (params.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
      const header = "Odoo " + revision.slice(0, 12) + " in " + checkout;
      const byKind = (item: Item, kind: string) => kind === "python"
        ? item.file.endsWith(".py") && !["cli", "lint"].includes(item.kind)
        : item.kind === kind;
      const counts = Object.fromEntries(kinds.map(k => [k, items.filter(item => byKind(item, k)).length]));
      if (!params.kind && !terms.length) {
        const text = [header, Object.entries(counts).map(([k, n]) => k + " " + n).join(", "), "Filter by kind or query."].join("\n");
        return { content: [{ type: "text", text }], structuredContent: { revision, total: items.length, counts, items: [] }, details: { revision } };
      }
      let hits: Set<string> | undefined;
      if (params.source && terms.length) {
        // Pass literal terms as data, never as shell syntax, options, or regular expressions.
        const files = await run(pi, "git", ["grep", "-IlziF", "--all-match", ...terms.flatMap(t => ["-e", t]), "--"], signal);
        hits = new Set(files.split("\0"));
      }
      const matches = items.filter(item => (!params.kind || byKind(item, params.kind)) &&
        (hits ? hits.has(item.file) : terms.every(term => (item.file + " " + item.label).toLowerCase().includes(term))));
      const start = params.offset ?? 0;
      const page = matches.slice(start, start + (params.limit ?? 15));
      const lines = page.map(item => [item.kind, item.file, item.label].filter(Boolean).join("  "));
      const output = truncateHead(lines.join("\n"), { maxLines: 50, maxBytes: 12 * 1024 });
      if (output.truncated) page.length = output.outputLines;
      if (output.truncated && !page.length) throw new Error("Result exceeds 12 KiB. Inspect " + matches[start].file);
      const next = start + page.length < matches.length ? start + page.length : undefined;
      const text = [header, matches.length + " matches", output.content, ...(next ? ["Next offset " + next] : [])].join("\n");
      const details = { revision, total: matches.length, ...(next ? { next } : {}) };
      return { content: [{ type: "text", text }], structuredContent: { ...details, counts, items: page }, details };
    },
  });
}
