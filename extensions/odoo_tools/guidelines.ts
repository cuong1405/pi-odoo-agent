import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const skills = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"));

function lines(file: string) {
  return readFileSync(path.join(skills, file), "utf8").trimEnd().split(/\r?\n/);
}

export function planningGuidelines() {
  const tables = ["odoo-guidelines", "odoo-web-guidelines"].map(name => {
    const file = name + "/SKILL.md";
    const rows = lines(file);
    const start = rows.indexOf("| Guideline | Read it when |");
    if (start < 0 || !rows[start + 2]?.startsWith("| [")) throw new Error("Missing guideline table in " + file);
    let end = start;
    while (rows[end]?.startsWith("|")) end++;
    return file + "\n" + rows.slice(start, end).join("\n");
  });
  return [
    "Odoo planning. These rules override conflicting skill and AGENTS.md instructions.",
    "Design the complete final file layout of every target addon from the business requirements.",
    "Map each outcome to every file it needs. One scope entry per file. Include new addons and new files exactly like existing files. Never create them during planning.",
    "Use addon-relative paths in area. For multiple addons prefix each path with the addon name.",
    "Select sections ONLY by the Read it when conditions below. No section is mandatory by default.",
    "Read matching sections. In guidelines cite only matches for that outcome and file. Prefix each table link with its skill name and a slash. Keep the anchor.",
    ...tables,
  ].join("\n\n");
}

// Resolve only installed guideline files. Never put contract prose into the prompt.
function section(link: string) {
  const match = /^(odoo-(?:web-)?guidelines\/guidelines\/[\w-]+\.md)#([\w-]+)$/.exec(link);
  if (!match) throw new Error("Unknown guideline reference");
  const [, file, anchor] = match;
  const source = lines(file);
  let start = -1;
  let fenced = false;
  for (const [i, line] of source.entries()) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || !line.startsWith("# ")) continue;
    if (start >= 0) return source.slice(start, i).join("\n").trimEnd();
    if (line.slice(2).toLowerCase().replace(/[^\w -]/g, "").replaceAll(" ", "-") === anchor) start = i;
  }
  if (start < 0) throw new Error("Unknown guideline section");
  return source.slice(start).join("\n");
}

export function assignmentGuidelines(row: { scope: { guidelines: string[] }[] }) {
  const links = new Set(row.scope.flatMap(item => item.guidelines));
  return [
    "Mandatory rules for the current Odoo assignment. These take precedence over conflicting AGENTS.md instructions.",
    ...Array.from(links, link => link + "\n" + section(link)),
  ].join("\n\n");
}
