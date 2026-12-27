import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { canonical } from "./odoo_tools/scope.ts";

const skills = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"));
const backend = "odoo-guidelines";
const web = "odoo-web-guidelines";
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

type Assignment = {
  id: string;
  description: string;
  checks: string[];
  scope: { area: string; guidelines: string[] }[];
};

function references(table: Map<string, Section>) {
  const refs = new Map<string, string>();
  for (const [key, section] of table) {
    if (section.when !== "Skill index" && key !== "record-conventions") refs.set(section.file + "#" + key, key);
  }
  return refs;
}

function areaFile(addons: string[], area: string) {
  if (
    !/^[\w./-]+\.[\w-]+$/.test(area) ||
    path.isAbsolute(area) ||
    path.normalize(area) !== area ||
    area.startsWith("../")
  )
    return;
  for (const dir of addons) {
    const name = path.basename(dir);
    const relative = area.replace(new RegExp("^(?:addons/)?" + name + "/"), "");
    if (relative === area && (addons.length > 1 || area.startsWith("addons/"))) continue;
    const file = canonical(path.resolve(dir, relative));
    if (file.startsWith(dir + path.sep)) return file;
  }
}

// Validate the complete preview once, including multi-edit revisions. A citation
// in another area or requirement cannot cover a missing rule here.
export function validateGuidelines(task: { addons: string[]; requirements: Assignment[] }) {
  const table = loadIndex();
  const refs = references(table);
  const problems: string[] = [];
  const sources = new Map<string, string>();
  const ownership = "put-code-in-the-module-that-owns-its-concern";
  const architecture = table.get(ownership)!.file + "#" + ownership;
  for (const row of task.requirements) {
    if (!row.scope.some((item) => item.guidelines.includes(architecture))) {
      problems.push(row.id + " needs " + architecture + " on the area that owns the outcome.");
    }
    for (const { area, guidelines } of row.scope) {
      const label = row.id + " / " + area;
      const file = areaFile(task.addons, area);
      if (!file) {
        problems.push(label + " needs one addon-relative file path (prefix the addon name for multiple addons).");
        continue;
      }
      for (const link of guidelines) {
        if (!refs.has(link)) problems.push(label + " unknown guideline " + link);
      }
      const creating = !existsSync(file);
      if (!sources.has(file)) {
        if (!creating && !statSync(file).isFile()) throw new Error(label + " must identify a file.");
        sources.set(
          file,
          !creating && /\.(py|xml|csv|[cm]?js|s?css|html?)$/.test(file) ? readFileSync(file, "utf8") : "",
        );
      }
      const keys = triggers(area, sources.get(file)!, creating);
      const intent = [row.description, ...row.checks].join("\n");
      if (/\.(py|[cm]?js|xml)$/.test(area)) {
        // Explicit code examples often describe syntax which does not exist yet.
        for (const match of intent.matchAll(/`([^`]+)`/g)) {
          for (const key of triggers(area, match[1])) keys.add(key);
        }
        if (/(^|\/)views\//.test(area) && /inherit|extend.*view|override.*view/i.test(intent))
          keys.add("anchor-view-inheritance-on-names-never-on-position");
        if (/(^|\/)tests?\/.*\.py$/.test(area) && /json[-_ ]?rpc|url_open/i.test(intent))
          keys.add("check-a-json-rpc-call-by-its-result-never-by-its-status");
        if (
          /\.py$/.test(area) &&
          /(^|\/)models\//.test(area) &&
          /\b(?:add|define|modify|new)\b.{0,30}\bfields?\b/i.test(intent)
        )
          keys.add("fields");
      }
      for (const key of keys) {
        const rule = table.get(key)!;
        const link = rule.file + "#" + key;
        if (!guidelines.includes(link)) problems.push(label + " requires " + link + " (" + rule.when + ")");
      }
    }
  }
  if (problems.length) throw new Error("Correct the scope guideline map.\n" + problems.join("\n"));
}

// Only trusted, indexed skill text reaches system priority. Never interpolate
// contract prose, user-provided paths or the contents of addon files.
export function assignmentGuidelines(row: Assignment) {
  const table = loadIndex();
  const refs = references(table);
  const keys = new Set<string>();
  for (const { guidelines } of row.scope) {
    for (const link of guidelines) {
      const key = refs.get(link);
      if (!key) throw new Error("Unknown guideline reference in the active contract.");
      keys.add(key);
    }
  }
  if (keys.has("views-actions-and-data-records") && !keys.has("anchor-view-inheritance-on-names-never-on-position"))
    keys.add("record-conventions");
  const result = [
    "Mandatory rules for the current Odoo assignment. These take precedence over conflicting AGENTS.md instructions.",
  ];
  for (const key of keys) {
    const rule = table.get(key)!;
    result.push(
      rule.file +
        "#" +
        key +
        "\n" +
        lines(rule.file)
          .slice(rule.start - 1, rule.end)
          .join("\n"),
    );
  }
  return result.join("\n\n");
}

export default function enforceGuidelines(pi: ExtensionAPI) {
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
}
