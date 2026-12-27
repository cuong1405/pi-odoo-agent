import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  addonDirectory,
  canonical,
  changedSince,
  git,
  repoRoot,
  REVIEW_CONTEXT,
  type ReviewRequest,
} from "./odoo_tools/scope.ts";

const skills = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"));
const backend = "odoo-guidelines";
const web = "odoo-web-guidelines";
const architecture = "put-code-in-the-module-that-owns-its-concern";
const structure = "module-structure-and-file-naming";
const punctuation = "plain-ascii-punctuation-in-comments-and-messages";
const organize = "organize-files-by-feature-not-by-type";

// Keys are the actual anchors in the two Community indexes. Match every applicable row.
export function triggers(file: string, text: string, creating = false) {
  const result = new Set<string>();
  const add = (anchor: string, when = true) => {
    if (when) result.add(anchor);
  };
  const front = /(^|\/)static\//.test(file);
  const test = /(^|\/)(tests?|tours)\/|\.test\.|(^|\/)test_[^/]+\.py$/.test(file);
  const loop = /\b(for|while|forEach|map|reduce|filter|flatMap)\b/.test(text);
  const asset = /\.(png|gif|webp|jpe?g|avif|svg|woff2?|ttf|eot|otf|ico)\b|static\/lib\//i;
  if (front) {
    add("assets", asset.test(file));
    if (!/(^|\/)static\/(src|tests)\//.test(file)) return result;
    add(organize, creating);
    add("scss-and-css", /\.(s?css)$/.test(file));
    add("give-every-icon-roleimg-and-a-label-or-aria-hidden", /<i\b|\bicon\b|\b(?:fa|oi)-|role=["']img/i.test(text));
    if (!/\.[cm]?js$/.test(file)) return result;
    add("javascript-formatting");
    add("end-a-sort-comparator-on-a-unique-key", /\b(sort|toSorted)\s*\(/.test(text));
    const requests = text.match(/\b(?:rpc|orm\.\w+|jsonrpc|fetch|call_kw)\s*\(/g)?.length ?? 0;
    add("batch-rpcs", requests > 1 || (loop && requests > 0));
    add("avoid-getters", /\bget\s+\w+\s*\(|\bcomputed\s*\(/.test(text));
    add("avoid-patching-javascript-code", /\b(?:patch|unpatch|extends|override|prototype)\b/.test(text));
    add("use-window-members-directly-not-the-browser-object", /\bbrowser\s*\.|@web\/core\/browser\/browser/.test(text));
    add(
      "use-the-owl-3-hooks-not-the-owl-2-compatibility-ones",
      /\b(?:use[A-Z]\w*|onMounted|onWill\w+|effect|render|signal|proxy|computed|setup)\s*\(/.test(text),
    );
    add(
      "order-concurrent-calls-with-the-concurrency-helpers",
      /\b(?:Promise|async|await|KeepLast|Mutex)\b|\.then\s*\(/.test(text) || requests > 1,
    );
    add(
      "pair-every-absence-check-with-a-positive-one",
      test &&
        /\.not\b|toHaveCount\(\s*0|:not\(|!\s*(?:query|contains)|isNotVisible|doesNotExist|waitForNone|count\s*:\s*0\b|:hasnot\(/i.test(
          text,
        ),
    );
    add(
      "freeze-the-time-when-a-test-meets-a-timer",
      test && /debounce|advanceTime|timer|delay|timeout|search|popover|tick\(/i.test(text),
    );
    return result;
  }

  add(structure, creating);
  const manifest = /(^|\/)__manifest__\.py$/.test(file);
  add("manifest", manifest);
  add("assets", manifest && asset.test(text));
  const python = file.endsWith(".py");
  const translate =
    /\b(?:_|_t|UserError|ValidationError|AccessError|RedirectWarning)\s*\(|\b(?:string|help|selection)\s*=|fields\.\w+\(\s*['"]/;
  if (python) {
    add("imports");
    add("naming-and-model-layout"); // odoo-review maps every Python file to both sections.
    add("translate-only-static-literals", translate.test(text));
    add(
      "recordsets-domains-and-context",
      /\b(?:self|env|Domain|domain|context|records?|with_context|browse|search\w*|filtered|mapped|ensure_one|read|write|create|unlink)\b/.test(
        text,
      ),
    );
    add(
      "computes-onchange-and-constraints",
      /\b(?:compute|inverse|depends\w*|onchange|constrains|index|Constraint|UniqueIndex|Index|_sql_constraints|model_create_multi)\b|def\s+(?:create|_compute_\w+)\b/.test(
        text,
      ),
    );
    add("end-_order-on-a-unique-field", /\b_order\b|\border\s*=|random order/.test(text));
    add("methods-and-extension-points", /\bdef\s+\w+|\bsuper\(/.test(text));
    add("transactions-and-exceptions", /\b(?:cr|cursor|commit|rollback|savepoint|try|except|raise)\b/.test(text));
    add(
      "fields",
      /\bfields\.\w+\s*\(|\b(?:related|compute|inverse|comodel_name|store|tracking|ondelete|readonly|index)\s*=/.test(
        text,
      ),
    );
    add("batch-orm-calls", loop && /\.(?:create|search\w*|_?read_group|write|browse|read|unlink)\s*\(/.test(text));
    add("use-search_fetch-when-the-domain-and-the-rules-are-simple", /\.search\s*\(/.test(text));
    add(
      "do-not-read-an-x2many-that-grows-without-bound",
      /\b\w+_ids\b|One2many|Many2many|\b(?:messages|followers|members|logs)\b/.test(text),
    );
    add("performance-conventions", loop || /\b(?:filtered|filtered_domain|mapped|grouped|sorted)\s*\(/.test(text));
  }
  add(
    "set-a-state-never-flip-it",
    /\b(?:state|active|is_published|is_favorite|(?:action_|button_|toggle_)?(?:archive|unarchive|publish|favorite|follow|unfollow)\w*)\b|\b(?:action|button|toggle)_\w+|<button\b/.test(
      text,
    ),
  );
  add("controllers", /(^|\/)controllers\//.test(file) || /@(?:http\.)?route\b/.test(text));
  add(
    "views-actions-and-data-records",
    /(^|\/)(views|data)\//.test(file) || /<(?:record|menuitem|template|xpath|act_window|odoo)\b/.test(text),
  );
  add("anchor-view-inheritance-on-names-never-on-position", /inherit_id|<xpath\b|\bposition\s*=|t-inherit/.test(text));
  add(
    "qweb-pdf-reports",
    /(^|\/)reports?\/|report[^/]*\.xml$/.test(file) ||
      /_get_report_values|ir\.actions\.report|web\.(?:external_layout|html_container)|<report\b/.test(text),
  );
  add(
    "access-rights",
    /(^|\/)security\/|ir\.model\.access\.csv$/.test(file) || /ir\.model\.access|ir\.rule|res\.groups/.test(text),
  );
  add("tests", test);
  add(
    "freeze-the-cursor-time-with-mock_datetime_and_now",
    test && /freeze_time|mock_datetime_and_now|create_date|write_date|cr\.now\(/.test(text),
  );
  add("check-a-json-rpc-call-by-its-result-never-by-its-status", test && /url_open|jsonrpc|json_rpc/.test(text));
  add("run-the-postcommit-hooks-a-test-depends-on", test && /postcommit|webhook|sync/i.test(text));
  add("clear-the-cache-before-acting-as-a-restricted-user", test && /with_user|with_company|@users\b/.test(text));
  add(
    punctuation,
    /#|"""|'{3}|<!--/.test(text) || translate.test(text) || /\b(?:string|help|title|placeholder)\s*=/.test(text),
  );
  add(
    "comment-a-deviation-the-requirements-force",
    /deviat|workaround|compatibility|spec requires|caller requires|noqa|pylint:\s*disable/i.test(text),
  );
  return result;
}

type Section = { file: string; title: string; when: string; start: number; end: number };
function lines(file: string) {
  return readFileSync(path.join(skills, file), "utf8").trimEnd().split(/\r?\n/);
}

// Use the pinned Markdown as the source of titles, conditions and line boundaries.
// H1s in fenced Python examples are comments, not new sections.
export function loadIndex() {
  const table = new Map<string, Section>();
  const files = new Map<string, string[]>();
  for (const name of [backend, web]) {
    const index = name + "/SKILL.md";
    const rows = lines(index);
    table.set(name, { file: index, title: name, when: "Skill index", start: 1, end: rows.length });
    for (const row of rows) {
      if (!row.startsWith("| [")) continue;
      const match = row.match(/^\| \[(.+?)\]\((guidelines\/[\w-]+\.md)#([\w-]+)\) \| (.+) \|$/);
      if (!match) throw new Error("Unexpected guideline row in " + index + ": " + row);
      const [, title, relative, anchor, when] = match;
      const file = name + "/" + relative;
      const source = files.get(file) ?? lines(file);
      files.set(file, source);
      let start = 0,
        end = source.length,
        fenced = false;
      for (const [i, line] of source.entries()) {
        if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
        if (fenced || !line.startsWith("# ")) continue;
        if (start) {
          end = i;
          break;
        }
        if (
          line
            .slice(2)
            .toLowerCase()
            .replace(/[^\w -]/g, "")
            .replaceAll(" ", "-") === anchor
        )
          start = i + 1;
      }
      if (!start || table.has(anchor)) throw new Error("Missing or duplicate section: " + file + "#" + anchor);
      table.set(anchor, { file, title, when, start, end });
      // XML's general conventions follow the inheritance-specific rule.
      if (relative === "guidelines/xml.md" && anchor === "views-actions-and-data-records") {
        const conventions = source.indexOf("## Record conventions");
        if (conventions >= 0)
          table.set("record-conventions", {
            file,
            title: "Record conventions",
            when,
            start: conventions + 1,
            end: source.length,
          });
      }
    }
  }
  return table;
}

const absolute = (cwd: string, file: string) =>
  path.resolve(cwd, file.replace(/^@/, "").replace(/^~\//, os.homedir() + "/"));

type Entry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

function startsTask(entry: Entry) {
  if (entry.type !== "message" || entry.message.role !== "user") return false;
  const body = entry.message.content;
  const text = typeof body === "string" ? body : body.find((part) => part.type === "text")?.text;
  return text?.startsWith('<skill name="odoo-task-requirements" ') ?? false;
}

// Rebuild evidence from the active branch, including partial reads. Never credit
// failed reads, a quoted answer, another branch, or lines from an older version.
function readEvidence(ctx: ExtensionContext, wanted: Set<string>, prior: Set<string>) {
  const branch = ctx.sessionManager.getBranch();
  const boundary = branch.findLastIndex(
    (entry) => prior.has(entry.id) || entry.type === "compaction" || startsTask(entry),
  );
  const calls = new Map<string, { file: string; offset: number }>();
  const sources = new Map([...wanted].map((file) => [file, lines(file)]));
  const seen = new Map<string, Set<number>>();
  for (const entry of branch.slice(boundary + 1)) {
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type !== "toolCall" || part.name !== "read" || typeof part.arguments.path !== "string") continue;
        const file = path.relative(skills, absolute(ctx.cwd, part.arguments.path));
        if (wanted.has(file)) calls.set(part.id, { file, offset: Number(part.arguments.offset ?? 1) });
      }
    }
    if (msg.role !== "toolResult" || msg.isError || msg.toolName !== "read") continue;
    const call = calls.get(msg.toolCallId);
    if (!call) continue;
    const { file, offset } = call;
    const source = sources.get(file)!;
    const covered = seen.get(file) ?? new Set<number>();
    const body = msg.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    body.split(/\r?\n/).forEach((line, i) => {
      if (source[offset + i - 1] === line) covered.add(offset + i);
    });
    seen.set(file, covered);
  }
  return (section: Section) => {
    const source = sources.get(section.file)!;
    const covered = seen.get(section.file);
    for (let n = section.start; n <= section.end; n++) {
      if (source[n - 1]?.trim() && !covered?.has(n)) return n;
    }
  };
}

function missingReads(ctx: ExtensionContext, keys: Set<string>, prior: Set<string>) {
  if (!keys.size) return;
  const table = loadIndex();
  if (keys.has("views-actions-and-data-records") && !keys.has("anchor-view-inheritance-on-names-never-on-position"))
    keys.add("record-conventions");
  const selected = new Set<Section>();
  for (const key of keys) {
    const rule = table.get(key);
    if (!rule) throw new Error("No indexed guideline for " + key);
    selected.add(table.get(rule.file.split("/")[0])!);
    selected.add(rule);
  }
  const missing = readEvidence(ctx, new Set([...selected].map((rule) => rule.file)), prior);
  const requests: string[] = [];
  for (const rule of selected) {
    const start = missing(rule);
    if (start)
      requests.push(
        `${rule.title} — ${rule.when}\nread ${path.join(skills, rule.file)} offset=${start} limit=${rule.end - start + 1}`,
      );
  }
  if (requests.length)
    return {
      block: true,
      reason: "Read these matching sections with Pi read, then retry. A full file also counts.\n" + requests.join("\n"),
    };
}

type Input = {
  path?: string;
  content?: string;
  edits?: { oldText: string; newText: string }[];
  command?: string;
  action?: string;
  args?: string[];
};

function fileText(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= 1024 * 1024 && /\.(py|xml|csv|[cm]?js|s?css|html?)$/.test(file)
    ? readFileSync(file, "utf8")
    : "";
}

const rejectedDraft = "odoo-rejected-draft";
type Draft = { file: string; digest: string; rules: string[] };

// Compare the proposed file, independent of tool, hunk order and surrounding context.
// This deliberately ignores cosmetic changes. It cannot judge semantic equivalence.
function draftDigest(file: string, input: Input) {
  const hash = (text: string) => createHash("sha256").update(text.replace(/\s+/gu, "")).digest("hex");
  let text = input.content;
  if (text === undefined) {
    const edits = input.edits ?? [];
    const original = existsSync(file) ? readFileSync(file, "utf8").replace(/\r\n?/g, "\n") : "";
    const changes = edits
      .map(({ oldText, newText }) => {
        const old = oldText.replace(/\r\n?/g, "\n");
        const start = original.indexOf(old);
        return { start, end: start + old.length, newText };
      })
      .sort((a, b) => b.start - a.start);
    text = original;
    for (const { start, end, newText } of changes) {
      if (start < 0) return hash(JSON.stringify(edits));
      text = text.slice(0, start) + newText + text.slice(end);
    }
  }
  if (/\.py$/.test(file)) text = text.replace(/#.*$/gm, "");
  if (/\.[cm]?js$|\.scss$/.test(file)) text = text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\.(xml|html?)$/.test(file)) text = text.replace(/<!--[\s\S]*?-->/g, "");
  return hash(text);
}

function checkDraft(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  file: string,
  input: Input,
  keys: Set<string>,
  prior: Set<string>,
) {
  const branch = ctx.sessionManager.getBranch();
  const drafts = new Map<string, string[]>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (startsTask(entry)) break;
    if (entry.type !== "custom" || entry.customType !== rejectedDraft) continue;
    const draft = entry.data as Draft;
    if (draft.file !== file) continue;
    if (!drafts.has(draft.digest)) drafts.set(draft.digest, draft.rules);
    for (const key of draft.rules) keys.add(key);
  }
  const missing = missingReads(ctx, keys, prior);
  if (!missing && !drafts.size) return;
  const digest = draftDigest(file, input);
  const revise =
    "Revise the rejected draft using the matching rules. Even an optimal draft must change. " +
    "Do not replay it, reformat it, add filler or switch tools. Keep the business outcome intact.";
  if (missing) {
    if ([...keys].some((key) => !drafts.get(digest)?.includes(key))) {
      pi.appendEntry<Draft>(rejectedDraft, { file, digest, rules: [...keys] });
    }
    return { block: true, reason: missing.reason + "\n" + revise };
  }
  if (drafts.has(digest)) {
    const table = loadIndex();
    const rules = [...keys].map((key) => table.get(key)!.title);
    return { block: true, reason: [revise, ...rules].join("\n") };
  }
}

function inspect(pi: ExtensionAPI, ctx: ExtensionContext, tool: string, input: Input, prior: Set<string>) {
  const keys = new Set<string>();
  const request: ReviewRequest = {};
  pi.events.emit(REVIEW_CONTEXT, request);
  const scope = request.resolve?.([], ctx.cwd);
  const addons = scope?.addons ?? [];
  function include(file: string, text: string, creating: boolean) {
    const owner = addons.find((dir) => file.startsWith(dir + path.sep)) ?? addonDirectory(file);
    if (!owner) return;
    const relative = path.relative(owner, file);
    keys.add(backend);
    keys.add(architecture);
    if (relative.startsWith("static/")) keys.add(web);
    for (const key of triggers(relative, text, creating)) keys.add(key);
  }

  // Recheck the task diff at verification and commit, including files created
  // outside edit/write. Use Git's original side too for deletions and renames.
  function checkChanges(root: string, base: string, staged: boolean) {
    const args = staged ? ["--cached"] : [base];
    const changed = staged
      ? git(root, ["diff", "--cached", "--no-renames", "--name-only", "-z"])?.split("\0").filter(Boolean)
      : changedSince(new Set([root]), base).map((change) => change.file);
    if (!changed) throw new Error("Could not inspect staged changes in " + root);
    for (const file of changed) {
      const abs = path.join(root, file);
      if (addons.length && !addons.some((dir) => abs.startsWith(dir + path.sep))) continue;
      if (!addonDirectory(abs, root) && !addons.length) continue;
      const created = git(root, ["cat-file", "-e", base + ":" + file]) === undefined;
      const patch = git(root, [
        "diff",
        ...args,
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--unified=3",
        "--",
        ":(literal)" + file,
      ]);
      if (patch === undefined) throw new Error("Cannot inspect " + file);
      include(
        abs,
        patch
          ? patch
              .split("\n")
              .filter((line) => /^[ +-]/.test(line) && !/^(---|\+\+\+)/.test(line))
              .join("\n")
          : fileText(abs),
        created,
      );
    }
  }

  if ((tool === "edit" || tool === "write") && input.path) {
    const file = canonical(absolute(ctx.cwd, input.path));
    if (file.startsWith(skills + path.sep) && /^odoo-/.test(path.relative(skills, file)))
      return { block: true, reason: "Installed Odoo skills are read-only." };
    const edits = input.edits ?? [];
    const code = input.content ?? edits.map((e) => e.oldText + "\n" + e.newText).join("\n");
    if (
      file.endsWith("_requirements.json") &&
      path.dirname(file) === path.resolve(process.env.ODOO_LOG_DIR || path.join(os.homedir(), "src/odoo/log"))
    ) {
      keys.add(architecture);
      // Plans often include paths before any addon files exist. Match the
      // declared area independently of the sections the agent chose to cite.
      for (const [, area] of code.matchAll(/"area"\s*:\s*"([^"]+)"/g)) {
        if (!/^[\w./-]+\.(?:py|xml|csv|[cm]?js|s?css|html?)$/.test(area)) continue;
        for (const key of triggers(area, "")) keys.add(key);
        if (/(^|\/)static\//.test(area)) keys.add(web);
      }
      // Only new citations in a partial edit must resolve. An old, invalid
      // citation must not prevent the agent from correcting the document.
      const citations = input.content ?? edits.map((e) => e.newText).join("\n");
      const index = loadIndex();
      for (const [, link, anchor] of citations.matchAll(
        /(odoo-(?:web-)?guidelines\/guidelines\/[\w-]+\.md)#([\w-]+)/g,
      )) {
        if (index.get(anchor)?.file !== link)
          return { block: true, reason: "Unknown guideline: " + link + "#" + anchor };
        keys.add(anchor);
      }
    } else {
      // Include the immediate surroundings of a partial edit, e.g. a field
      // declaration above the changed keyword or the loop wrapping an RPC.
      let context = "";
      if (edits.length) {
        const original = fileText(file);
        for (const { oldText } of edits) {
          const at = oldText ? original.indexOf(oldText) : -1;
          if (at < 0) continue;
          context +=
            original
              .slice(Math.max(0, at - 500), at)
              .split("\n")
              .slice(-4)
              .join("\n") + "\n";
        }
      }
      include(file, context + code, !existsSync(file));
      if (keys.size) return checkDraft(pi, ctx, file, input, keys, prior);
    }
  } else if (tool === "odoo_verify" && scope?.base && scope.canVerify) {
    for (const root of scope.roots) checkChanges(root, scope.base, false);
  } else if (tool === "odoo_source") {
    if (input.args?.includes("--help")) return;
    if (input.action === "scaffold") [architecture, structure, "manifest"].forEach((k) => keys.add(k));
    if (input.action?.startsWith("js-format")) keys.add("javascript-formatting");
    if (input.action?.startsWith("python-format")) keys.add("imports");
  } else if (tool === "bash") {
    const command = input.command ?? "";
    let directory = ctx.cwd;
    for (const part of command.split(/[;&|\n]/)) {
      const words =
        part
          .trim()
          .match(/"[^"]*"|'[^']*'|[^\s]+/g)
          ?.map((w) => w.replace(/^['"]|['"]$/g, "")) ?? [];
      if (words[0] === "cd" && words[1]) {
        directory = absolute(directory, words[1]);
        continue;
      }
      let cwd = directory;
      if (words.at(0) === "git") {
        words.shift();
        while (words[0] === "-C" && words.length > 1) {
          words.shift();
          cwd = absolute(cwd, words.shift()!);
        }
        if (words[0] === "commit" && !words.some((w) => ["--help", "--dry-run", "-h"].includes(w))) {
          const root = repoRoot(cwd);
          if (scope?.base) {
            for (const dir of scope.roots) checkChanges(dir, scope.base, false);
          } else if (root) {
            checkChanges(root, "HEAD", true);
          }
          if (scope || keys.size || addonDirectory(cwd + "/.")) keys.add(punctuation);
        }
      }
      if (["mv", "cp", "touch", "mkdir", "rm"].includes(words[0])) {
        for (const word of words.slice(1).filter((w) => !w.startsWith("-"))) include(absolute(cwd, word), "", true);
      }
      if (
        scope &&
        (/^(?:tee|patch|apply|sed\s+-\w*i|perl\s+-\w*i)\b/.test(words.join(" ")) ||
          /(?:^|\s)>{1,2}\s*[^&\s]+\.(?:py|xml|js|scss|csv)\b/.test(part))
      ) {
        return { block: true, reason: "Use edit or write for addon changes so Pi can match the guideline sections." };
      }
    }
  }
  return missingReads(ctx, keys, prior);
}

export default function enforceGuidelines(pi: ExtensionAPI) {
  let prior = new Set<string>();
  pi.on("session_start", (_event, ctx) => {
    // Startup can reopen a saved session. Include other branches in case the user navigates back.
    prior = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
  });

  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    const rule = "Use odoo-git only before drafting or revising a commit message.";
    options.contextFiles = options.contextFiles.map((file) =>
      path.basename(file.path) === "AGENTS.md"
        ? { ...file, content: file.content.replace("- Branch, commit, PR → odoo-git", "- " + rule) }
        : file,
    );
    options.skills = options.skills.map((skill) =>
      skill.name === "odoo-git" ? { ...skill, description: rule } : skill,
    );
  });

  pi.on("tool_call", (event, ctx) => {
    if (!["write", "edit", "odoo_verify", "odoo_source", "bash"].includes(event.toolName)) return;
    try {
      return inspect(pi, ctx, event.toolName, event.input as Input, prior);
    } catch (error) {
      return { block: true, reason: "Cannot check Odoo guideline reads: " + String(error) };
    }
  });
}
