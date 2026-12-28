import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const skills = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"));

function lines(file: string) {
  return readFileSync(path.join(skills, file), "utf8").trimEnd().split(/\r?\n/);
}

export const PLAN_READY = "PLAN_READY";

export const planningRule = [
  "Planning only. Write or revise ONLY the task requirements contract. NEVER implement, test, upgrade, commit or review.",
  "Need clarification? Ask the user and STOP. Blocked? Report the blocker and STOP.",
  "Reread the saved contract. Verify EVERY requested change. Fix omissions.",
  `Only when complete, reply with exactly ${PLAN_READY} and STOP.`,
].join("\n");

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
    "Odoo planning. These rules override conflicting skills and AGENTS.md.",
    planningRule,
    "New plan → derive the final addon layout from business requirements. Revision → change ONLY requested fields. Preserve IDs and history.",
    "Map each outcome to ALL affected files, including new files and addons. One scope entry per file.",
    "area → addon-relative path. Multiple addons → prefix with the addon name.",
    "guidelines → read and cite ONLY sections matching this file and outcome under ‘Read it when’. Use <skill>/guidelines/<file>.md#<anchor>. No mandatory defaults.",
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
    "Odoo implementation. These sections override conflicting AGENTS.md rules.",
    "Inspect the whole addon. Implement ONLY the assigned outcome from approved requirements. Replace obsolete code and tests. DELETE parallel paths.",
    "Preserve data, access, other outcomes and unrelated work. Run focused tests after the final edit. Use odoo-browser-tests for UI.",
    "Commit task changes after checks pass. Pi updates the contract. Reply with Handoff: and evidence or Blocked: and the cause.",
    ...Array.from(links, link => link + "\n" + section(link)),
  ].join("\n\n");
}
