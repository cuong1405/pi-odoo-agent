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
    "ONLY user requirements and approved clarifications define behavior. Keep implementation choices out of business requirements.",
    "Write acceptance checks as starting state, user action and observable result. NEVER invent checks to cover code paths.",
    "New plan → inspect every target addon. Design the final layout from scratch. Identify obsolete business logic and tests.",
    "Map each outcome to ALL files to create, rewrite or delete, including tests and new addons. One scope entry per file.",
    "Revision → change ONLY requested fields. Preserve IDs and history.",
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
    "Implement ONLY the assigned outcome. The approved contract defines behavior. Existing code, tests and handoffs do not.",
    "BEFORE editing, inspect EVERY file in each target addon. Trace all callers. Map each test to an acceptance check or a documented regression risk.",
    "Design from scratch using current Odoo APIs. Ignore diff size. REWRITE affected business logic and tests end to end. NEVER append a workaround to preserve old code.",
    "Update ALL callers. DELETE dead code, superseded paths, duplicate helpers and unsupported fallbacks NOW. Keep only what requirements, Odoo or data integrity demand.",
    "DELETE obsolete tests. MERGE overlapping cases. REPLACE private implementation checks with observable outcomes. Extend an existing test first.",
    "Start with the assigned acceptance checks. Add a case ONLY for a distinct business failure still untested. NEVER chase line or branch coverage.",
    "Use real entry points and minimal fixtures. Verify external formats independently. Preserve required access, negative and boundary checks.",
    "STOP adding tests once the checks and known regression risks are proven. NEVER weaken expectations to pass.",
    "Failure → follow AGENTS.md SOURCE AND DEBUGGING in order. NEVER patch or retry on a guess. Third identical failure → block that check.",
    "Before EVERY odoo_test call, identify the unproven acceptance check or the change that invalidated a result. Neither → SKIP the run. Reuse passing evidence.",
    "Batch related edits. After the last relevant change, run ONLY affected methods (:Class.test_method). Business logic → tests exercising that logic. Assertion → that test only. Shared fixture or helper behavior → dependent tests only.",
    "Documentation, comments, formatting and behavior-neutral import changes → static checks only. NEVER rerun passing tests just to be safe.",
    "Verify upgrades ONLY when upgrade behavior changed or required upgrade evidence is missing. Full suite ONLY during final verification or review. NEVER cycle through all classes to bypass this rule.",
    "BLOCK handoff for dead code, redundant tests or missing, skipped or stale required evidence. Only changes affecting what a check exercises or asserts make its result stale.",
    "Commit task changes after checks pass. Pi updates the contract. Reply with Handoff: and evidence or Blocked: and the cause.",
    ...Array.from(links, link => link + "\n" + section(link)),
  ].join("\n\n");
}
