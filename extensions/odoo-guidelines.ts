import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { canonical } from "./odoo_tools/scope.ts";

const skills = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"));
const backend = "odoo-guidelines";
const web = "odoo-web-guidelines";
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
    if (section.when !== "Skill index") refs.set(section.file + "#" + key, key);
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

// Validate declared paths and citations only. The contract selects the rules.
export function validateGuidelines(task: { addons: string[]; requirements: Assignment[] }) {
  const table = loadIndex();
  const refs = references(table);
  const problems: string[] = [];
  for (const row of task.requirements) {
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
      if (existsSync(file) && !statSync(file).isFile()) problems.push(label + " must identify a file.");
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
