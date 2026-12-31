import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const skills = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"));

function lines(file: string) {
  return readFileSync(path.join(skills, file), "utf8").trimEnd().split(/\r?\n/);
}

export const planningRule = [
  "Odoo planning only. Edit ONLY the contract draft. NEVER implement, test, upgrade, commit or review.",
  "Preserve approved business behavior, not existing designs. Prefer native Odoo. Replace flawed logic; NEVER layer patches. Leave minimal code alone.",
  "Every plan and revision: audit every requirement, including completed ones, and all declared addon files, including unchanged code and tests, unless the user narrows scope. Check callers and guidelines.",
  "Write each requirement's checks now: state → action → observable result. NEVER invent behavior or target coverage.",
  "For each necessary change, name the file and exact symbol, XML ID or assertion. Explain why. Write explicit checks:",
  "Remove: identify exactly what must disappear. Eliminate dead code, redundant overrides, duplicate paths, obsolete hooks, registrations and overlapping tests.",
  "Rewrite: name what must disappear and its smallest compliant replacement.",
  "Add: name the missing behavior and minimum addition. Test only distinct outcomes.",
  "Specify how to verify removal and retained behavior. Map every changed file to matching guideline sections.",
  "Unclear? Ask the user and STOP. Blocked? Report the blocker and STOP.",
  "PLAN_REJECTED → fix the draft and retry.",
  "Reread the saved contract. Verify EVERY requested change. Fix omissions.",
  "Only when complete, call odoo_confirm_plan and end the turn.",
].join("\n");

export function planningGuidelines(draft?: string) {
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
    planningRule,
    ...(draft ? ["Draft: " + draft] : []),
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
    "Odoo implementation. Edit only the assigned behavior in the listed areas. Meet every acceptance check with minimal code. Follow the Odoo guidelines below.",
    "Replace rather than layer fixes. Update callers. Delete dead code, duplicate paths and speculative fallbacks.",
    "Test distinct required behaviors. Merge overlapping tests and delete obsolete ones. Leave test execution and upgrade verification to managed review.",
    "For required edits elsewhere, report Blocked with the affected check and missing area. Commit scoped changes or hand off without changes if already compliant.",
    ...Array.from(links, link => link + "\n" + section(link)),
  ].join("\n\n");
}

export function taskTools(phase: "planning" | "implementation" | "review", available: Set<string>) {
  const planning = phase === "planning";
  const review = phase === "review";
  const destination = planning ? "the contract draft" : review ? "review.json" : "assigned addon files";
  const usage: Record<string, string> = {
    read: "Inspect Community source, addon files, required skills and evidence. Finish truncated reads.",
    bash: "Search absolute paths with fd and rg. Inspect Git." +
      (phase === "implementation" ? " Edit only contract addons and /tmp. Use normal Git commands to commit only assigned changes." : " Use read-only commands."),
    edit: "Replace unique, exact text in " + destination + " only.",
    write: "Create or fully rewrite " + destination + " only.",
    odoo_source: planning ? "Inspect addon size with cloc. Leave files unchanged."
      : review ? "Check the diff or lint without modifying addon files."
      : "Start with check-diff. For targeted lint or formatting choose a -diff or -all action. Omit args. Inspect the resulting diff.",
    odoo_shell: "Probe specific ORM questions. Pass the affected user's XML ID for access checks. The default is superuser.",
    odoo_module: planning ? "Inspect status or list installed modules." : "Check module state or prepare the task QA installation.",
    describe_screenshot: "Inspect visible UI facts in an existing screenshot.",
  };
  if (review) Object.assign(usage, {
    odoo_verify: "After saving initial verdicts, verify all contract addons in order. Reuse valid evidence.",
    odoo_migration: "Rehearse required upgrades from the pinned base on isolated data.",
    odoo_db: "Manage task databases only. Keep primary QA populated.",
    odoo_populate: "Generate bulk QA fixtures only when required.",
    odoo_i18n: "Check translations against exported terms.",
    odoo_server: "Start a local server for manual UI checks and stop it afterward.",
  });
  const lines = Object.entries(usage).filter(([name]) => available.has(name))
    .map(([name, purpose]) => `- ${name} — ${purpose}`);
  if (planning) {
    const deferred = ["odoo_db", "odoo_migration", "odoo_populate", "odoo_i18n", "odoo_server"].filter(name => available.has(name));
    if (deferred.length) lines.push("Leave " + deferred.join(", ") + " for managed review. Keep planning read-only.");
  }
  return lines.length ? [`Odoo ${phase} tools`, ...lines].join("\n") : "";
}
