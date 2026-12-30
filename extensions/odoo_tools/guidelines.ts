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
  "PLAN_REJECTED → fix the draft and retry.",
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
    "ONLY user requirements and approved clarifications define behavior. NEVER invent checks to cover code paths.",
    "Design the final addon from the contract. NEVER preserve a layout because it exists. Identify obsolete business logic and tests to DELETE.",
    "Map each outcome to ALL files to create, rewrite or delete, including tests and new addons. One scope entry per file.",
    "area → addon-relative path. Multiple addons → prefix with the addon name.",
    "guidelines → read and cite ONLY sections matching this file and outcome under ‘Read it when’. Use <skill>/guidelines/<file>.md#<anchor>. No mandatory defaults.",
    ...tables,
  ].join("\n\n");
}

// Resolve only installed guideline files. Never put contract prose into the prompt.
function section(link: string) {
  const match = /^(odoo-(?:web-)?guidelines\/guidelines\/[\w-]+\.md)#([\w-]+)$/.exec(link);
  if (!match) throw new Error("Unknown guideline reference: " + link);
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
  if (start < 0) throw new Error("Unknown guideline section: " + link);
  return source.slice(start).join("\n");
}

export function validateGuidelines(rows: { id: string; scope: { guidelines: string[] }[] }[]) {
  const refs = new Map<string, Set<string>>();
  for (const row of rows) {
    for (const link of row.scope.flatMap(item => item.guidelines)) {
      if (!refs.has(link)) refs.set(link, new Set());
      refs.get(link)!.add(row.id);
    }
  }
  const errors: string[] = [];
  for (const [link, ids] of refs) {
    try { section(link); }
    catch { errors.push("Requirement " + [...ids].join(", ") + ": unresolved guideline " + link); }
  }
  if (errors.length) throw new Error(errors.join("\n") + "\nUse the exact file and anchor from the index.");
}

export function assignmentGuidelines(row: { scope: { guidelines: string[] }[] }) {
  const links = new Set(row.scope.flatMap(item => item.guidelines));
  return [
    "Odoo implementation. These sections override conflicting AGENTS.md rules.",
    "Implement ONLY the assigned outcome. The contract defines behavior. FOLLOW EVERY assigned Odoo guideline. Old code and tests have NO authority.",
    "Focus on writing code and tests. Review owns test execution. Use shell commands and targeted probes to answer concrete implementation questions. NEVER use odoo_shell or scripts to run or recreate tests for reassurance, baseline confirmation or a pre-handoff check.",
    "Limit investigation to the assigned requirement and its acceptance checks. Trace callers and overrides outside its listed areas only as needed to understand that behavior. Keep those dependencies read-only.",
    "Only add, rewrite or delete code and tests within the listed areas and for this requirement. NEVER search for, investigate or fix unrelated defects, even in a listed file.",
    "If a required change falls outside scope, report Blocked with the affected check and missing area.",
    "NEVER keep code just to be safe. Ignore diff size. REWRITE conflicting logic end to end. NEVER append a workaround or parallel path.",
    "Update affected callers within scope. DELETE dead code, obsolete branches, duplicate helpers and speculative fallbacks in the SAME change.",
    "DELETE obsolete tests. MERGE overlapping cases. Keep only distinct contract outcomes. Exercise real entry points as the intended user.",
    "Reuse valid evidence. If the scoped implementation already satisfies the requirement and guidelines, hand off without changes. Otherwise commit the scoped changes and hand off.",
    ...Array.from(links, link => link + "\n" + section(link)),
  ].join("\n\n");
}
