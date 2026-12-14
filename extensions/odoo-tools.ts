/** Read-only discovery. Never execute a candidate script to learn its purpose. */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, isToolCallEventType, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { trackTask } from "./odoo_tools/task-scope.ts";

const checkout = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/odoo/skills")));
const python = path.resolve(checkout, "../.venv/bin/python");
const cliHelp = fileURLToPath(new URL("./odoo_tools/cli_help.py", import.meta.url));
const lintRoot = "odoo/addons/test_lint/tests/";
const packageFile = "addons/web/tooling/_package.json";
const kinds = ["cli", "shell", "script", "lint", "npm", "config", "upgrade", "library", "python"] as const;
type Kind = typeof kinds[number];
type Item = { kind: Kind; file: string; label: string; command?: string; option?: string; matched?: string[] };
type HelpRow = [file: string, command: string, option: string, description: string | null];
const scriptKinds = new Set<Kind>(["shell", "script", "upgrade", "npm"]);
const kindSchema = Type.Unsafe<Kind>(StringEnum(kinds, {
  description: "script includes shell, Python entry points, upgrades and npm. python includes every tracked .py file.",
}));

function byKind(item: Item, kind: Kind) {
  if (kind === "script") return scriptKinds.has(item.kind);
  if (kind === "python") return item.file.endsWith(".py") && !["cli", "lint"].includes(item.kind);
  return item.kind === kind;
}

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
    run(pi, "git", ["grep", "-IlzE", "^#!.*(python|/sh|bash|dash|zsh|ksh|env sh|uv run)|^if __name__ *== *.__main__."], signal),
    run(pi, python, ["-B", cliHelp], signal),
  ]);
  const files = tracked.split("\0").filter(Boolean);
  const candidatesSet = new Set(candidates.split("\0"));
  const items: Item[] = [];
  const add = (kind: Kind, file: string, label = "") => items.push({ kind, file, label });
  const source = (file: string) => readFile(path.join(checkout, file), "utf8");
  for (const [file, command, option, description] of JSON.parse(cli) as HelpRow[]) {
    const name = ["odoo-bin", command, option].filter(Boolean).join(" ");
    const label = [name, description?.trim().replace(/\s+/g, " ")].filter(Boolean).join(" | ");
    items.push({ kind: "cli", file, label, command, ...(option ? { option } : {}) });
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
      if (file.startsWith("odoo/upgrade_code/")) add(/^def upgrade\(/m.test(await source(file)) ? "upgrade" : "library", file);
      else if (candidatesSet.has(file) || file.includes("/scripts/")) add("script", file);
      else if (/\/tools(?:\/|\.py$)/.test(file)) add("library", file);
      else add("python", file);
    } else if (file.endsWith(".rng") || file === "ruff.toml" || file.startsWith("addons/web/tooling/")) {
      add("config", file);
    }
  }
  // Script names often say little about purpose. Keep their text local to
  // discovery so a normal query can also find flags, comments and calls.
  const scripts = new Map<Item, string>();
  for (const item of items) {
    if (scriptKinds.has(item.kind) && item.kind !== "npm") {
      scripts.set(item, (await source(item.file)).toLowerCase());
    }
  }
  return { items, scripts };
}

function guidance(items: Item[], revision: string) {
  const available = kinds.filter(kind => items.some(item => item.kind === kind));
  return [
    "Odoo Community " + revision.slice(0, 12) + " indexed by odoo_tools. Start with odoo_tools {} for commands and scripts (" + available.join(", ") + ") or search directly. Queries include CLI help and script contents. Narrow by command or path. Use source=true for API definitions and usages.",
    "For interactive tools, inspect the prompts, choose answers from the requirements, applicable Odoo guidelines and source, and supply them via flags or stdin. Never ask the user for input or approval. Respect protected resources and never invent credentials.",
  ].join("\n");
}

function scopedPath(value?: string) {
  if (!value) return "";
  if (path.isAbsolute(value) || value.split("/").includes("..") || value.includes("\0")) {
    throw new Error("Use a file or directory relative to the Odoo Community checkout.");
  }
  const normalized = path.normalize(value).replace(/\/$/, "");
  return normalized === "." ? "" : normalized;
}

// Don't let words scattered through a long migration crowd out a relevant
// command or short script. Explicit source searches still span the whole file.
function scriptMatch(body: string, terms: string[]) {
  let best: string[] = [];
  let line = 0;
  let words = 0;
  for (const block of body.split(/\n\s*\n/)) {
    const found = terms.filter(term => block.includes(term));
    if (!found.length || found.length < best.length) continue;
    const tokens = new Set(block.split(/[^a-z0-9]+/));
    const whole = found.filter(term => tokens.has(term)).length;
    if (found.length === best.length && whole <= words) continue;
    best = found;
    words = whole;
    line = body.slice(0, body.indexOf(block) + block.indexOf(found[0])).split("\n").length;
    if (words === terms.length) break;
  }
  return { best, line, words };
}

// A match elsewhere in the package file does not identify an npm script.
function sourceTerms(item: Item, terms: string[]) {
  return item.kind === "npm" ? terms.filter(term => item.label.toLowerCase().includes(term)) : terms;
}

function rank(items: Item[], terms: string[], options: {
  allowPartial: boolean; scripts?: Map<Item, string>; contents?: Map<string, string[]>;
}) {
  const hits: { item: Item; count: number; score: number }[] = [];
  for (const item of items) {
    const text = (item.file + " " + item.label).toLowerCase();
    const body = options.scripts?.get(item);
    const extra = body && terms.length ? scriptMatch(body, terms.filter(term => !text.includes(term))) : undefined;
    const found = options.contents
      ? sourceTerms(item, options.contents.get(item.file) ?? [])
      : terms.filter(term => text.includes(term) || extra?.best.includes(term));
    const partial = found.length < terms.length;
    if (partial && (!options.allowPartial || !found.length)) continue;
    // The common executable prefix alone says nothing about an operation.
    if (partial && found.length === 1 && found[0] === "odoo-bin") continue;
    const name = (item.command ? [item.command, item.option].join(" ") : path.basename(item.file)).toLowerCase();
    const score = found.filter(term => name.includes(term)).length + found.filter(term => text.includes(term)).length + (extra?.words ?? 0);
    let result = item;
    if (extra?.best.length) {
      result = { ...item, label: "Script contains " + extra.best.join(", ") + " (first term at line " + extra.line + ")" };
    }
    hits.push({ item: partial ? { ...result, matched: found } : result, count: found.length, score });
  }
  // For equal scores show command summaries before their individual flags.
  const hasFullMatch = hits.some(hit => hit.count === terms.length);
  return hits.filter(hit => !hasFullMatch || hit.count === terms.length)
    .sort((a, b) => b.count - a.count || b.score - a.score || Number(!!a.item.option) - Number(!!b.item.option))
    .map(hit => hit.item);
}

async function searchSource(pi: ExtensionAPI, items: Item[], terms: string[], scope: string,
                            kind: Kind | undefined, allowPartial: boolean, signal?: AbortSignal) {
  if (!items.length) return [];
  // Search the tracked tree recursively. Keep options and Git pathspec syntax out of user input.
  const paths = scope ? [":(literal)" + scope] : kind === "python" ? ["*.py"] : [];
  if (!scope && kind && kind !== "python") {
    for (const file of new Set(items.map(item => item.file))) paths.push(":(literal)" + file);
  }
  const grep = async (all: boolean) => {
    const args = ["grep", "-IlziF", ...(all ? ["--all-match"] : []), ...terms.flatMap(t => ["-e", t]), "--", ...paths];
    return new Set((await run(pi, "git", args, signal)).split("\0"));
  };
  const exact = await grep(true);
  const hits = items.filter(item => exact.has(item.file) && sourceTerms(item, terms).length === terms.length);
  if (hits.length || !allowPartial || terms.length < 2) return hits;

  // Only on a miss, score files containing at least one term. Avoid a full Git scan per term.
  const any = await grep(false);
  const files = [...new Set(items.map(item => item.file).filter(file => any.has(file)))];
  const contents = new Map<string, string[]>();
  for (let i = 0; i < files.length; i += 16) {
    signal?.throwIfAborted();
    await Promise.all(files.slice(i, i + 16).map(async file => {
      const text = (await readFile(path.join(checkout, file), { encoding: "utf8", signal })).toLowerCase();
      contents.set(file, terms.filter(term => text.includes(term)));
    }));
  }
  return rank(items, terms, { allowPartial, contents });
}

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
  let cache: { revision: string; items: Item[]; scripts: Map<Item, string> } | undefined;
  const inventory = async (signal?: AbortSignal, refresh = false) => {
    const revision = (await run(pi, "git", ["rev-parse", "HEAD"], signal)).trim();
    if (refresh || cache?.revision !== revision) cache = { revision, ...await discover(pi, signal) };
    return cache;
  };

  let searchedRevision: string | undefined;
  const task = trackTask(pi, {
    name: "odoo_tools",
    promptGuidelines: [
      "For Odoo work, use odoo_tools to find native commands, scripts and framework APIs. Check their help or source and use them whenever applicable.",
      "Before custom scripting for Odoo, complete an odoo_tools query for the operation. Reuse Odoo APIs for any remaining gap.",
    ],
    reset() {
      searchedRevision = undefined;
    },
    user() {
      searchedRevision = undefined;
    },
    async section(ctx) {
      try {
        const { items, revision } = await inventory(ctx.signal);
        return guidance(items, revision);
      } catch (error) {
        searchedRevision = undefined;
        ctx.signal?.throwIfAborted();
        const message = "Odoo tools unavailable. Retry odoo_tools with refresh=true. " + String(error).slice(0, 350);
        ctx.ui.notify(message, "warning");
        return message;
      }
    },
  });

  pi.on("tool_result", event => {
    if (event.toolName !== "odoo_tools" || event.isError || !task.active() || !task.enabled()) return;
    if (typeof event.input.query !== "string" || !event.input.query.trim()) return;
    const result = event.structuredContent;
    if (result && typeof result === "object" && "revision" in result && result.revision === cache?.revision) {
      searchedRevision = cache?.revision;
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (!task.active() || !task.enabled() || (searchedRevision && searchedRevision === cache?.revision)) return;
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
    description: "Read-only Odoo Community discovery. Start with {} for commands and scripts. Search CLI help, paths and script contents, then narrow recursively by command or path. Inspect script candidates before use.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      query: Type.Optional(Type.String({ maxLength: 240, description: "Space-separated literal substrings in names, paths, help and scripts. Prefer short operation terms." })),
      partial: Type.Optional(Type.Boolean({ description: "If no result contains every term, rank partial matches by terms found (default true)." })),
      command: Type.Optional(Type.String({ description: "CLI command or subcommand from the directory, without odoo-bin. Includes descendants." })),
      path: Type.Optional(Type.String({ description: "Checkout-relative file or directory, including all subdirectories." })),
      source: Type.Optional(Type.Boolean({ description: "Search file contents across lines, including framework helpers." })),
      kind: Type.Optional(kindSchema),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      refresh: Type.Optional(Type.Boolean({ description: "Rescan uncommitted changes to tracked files." })),
    }),
    outputSchema: Type.Object({
      revision: Type.String(), total: Type.Integer(), next: Type.Optional(Type.Integer()),
      counts: Type.Optional(Type.Record(Type.String(), Type.Integer())),
      commands: Type.Optional(Type.Array(Type.String())),
      scripts: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))),
      partial: Type.Optional(Type.Boolean()),
      items: Type.Array(Type.Object({
        kind: kindSchema, file: Type.String(), label: Type.String(),
        command: Type.Optional(Type.String()), option: Type.Optional(Type.String()),
        matched: Type.Optional(Type.Array(Type.String())),
      })),
    }),
    async execute(_id, params, signal) {
      const { items, scripts, revision } = await inventory(signal, params.refresh);
      const terms = [...new Set((params.query ?? "").toLowerCase().split(/\s+/).filter(Boolean))];
      const scope = scopedPath(params.path);
      const command = params.command?.trim().toLowerCase().replace(/\s+/g, " ");
      if (command && params.kind && params.kind !== "cli") throw new Error("command requires kind cli or no kind.");
      const header = "Odoo " + revision.slice(0, 12) + " in " + checkout;
      const counts = Object.fromEntries(kinds.map(k => [k, items.filter(item => byKind(item, k)).length]));
      if (!params.kind && !terms.length && !scope && !command) {
        const commands = items.flatMap(item => item.command && !item.option ? [item.command] : []);
        const directory = Object.fromEntries([...scriptKinds].map(kind => [
          kind, items.filter(item => item.kind === kind).map(item => kind === "npm"
            ? item.label.split(" | ")[0] : path.basename(item.file)),
        ]));
        const text = [
          header, Object.entries(counts).map(([k, n]) => k + " " + n).join(", "),
          "odoo-bin --addons-path=addons help", commands.join(", "),
          ...Object.entries(directory).map(([kind, names]) => (kind === "script" ? "Python candidates" : kind) + "  " + names.join(", ")),
          'Use {"command":"<name>"} for options and subcommands or {"kind":"script","query":"<terms>"} for scripts of any kind.',
          "Use path for a subtree and source=true for contents. Shared CLI options appear under server.",
        ].join("\n");
        const structuredContent = { revision, total: items.length, counts, commands, scripts: directory, items: [] };
        return { content: [{ type: "text", text }], structuredContent, details: { revision } };
      }
      const searchFiles = params.source && terms.length > 0;
      const candidates = items.filter(item => {
        if (params.kind && !byKind(item, params.kind)) return false;
        if (scope && item.file !== scope && !item.file.startsWith(scope + "/")) return false;
        if (command && item.command !== command && !item.command?.startsWith(command + " ")) return false;
        // A file hit identifies the command's source, not every flag defined there.
        if (searchFiles && item.command) {
          return !item.option && (command ? item.command === command : !item.command.includes(" "));
        }
        return true;
      });
      const allowPartial = params.partial !== false;
      const matches = searchFiles
        ? await searchSource(pi, candidates, terms, scope, params.kind, allowPartial, signal)
        : rank(candidates, terms, { allowPartial, scripts });
      const partial = !!matches[0]?.matched;
      const start = params.offset ?? 0;
      const page = matches.slice(start, start + (params.limit ?? 15));
      const lines = page.map(item => [
        item.kind, item.file, item.label, item.matched && "[matched " + item.matched.join(", ") + "]",
      ].filter(Boolean).join("  "));
      const output = truncateHead(lines.join("\n"), { maxLines: 50, maxBytes: 12 * 1024 });
      if (output.truncated) page.length = output.outputLines;
      if (output.truncated && !page.length) throw new Error("Result exceeds 12 KiB. Inspect " + matches[start].file);
      const next = start + page.length < matches.length ? start + page.length : undefined;
      const text = [
        header, matches.length + (partial ? " partial" : "") + (matches.length === 1 ? " match" : " matches") +
          (partial ? " (no result matched all terms)" : ""),
        output.content, next && "Next offset " + next,
        !matches.length && "Try fewer terms or a broader scope. Use git grep in the addon repository for custom code.",
      ].filter(Boolean).join("\n");
      const details = { revision, total: matches.length, partial, ...(next ? { next } : {}) };
      const structuredContent = { ...details, counts, items: page };
      return { content: [{ type: "text", text }], structuredContent, details };
    },
  });
}
