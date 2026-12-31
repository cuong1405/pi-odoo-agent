import { Type } from "typebox";
/** Require a fresh odoo-review verdict for every business requirement. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEditTool, type EditToolInput, type SessionBoundaryDraft, type ExtensionAPI, type ExtensionContext, type WriteToolInput } from "@earendil-works/pi-coding-agent";
import { implementationBlock, implementationCommand, REVIEW_CONTEXT, type ReviewRequest, addonDirectory, addonRepo, addonRoot, canonical, changedSince, git, repoRoot } from "./odoo_tools/scope.ts";
import { assignmentGuidelines, planningGuidelines, planningRule, taskTools, validateGuidelines } from "./odoo_tools/guidelines.ts";
import { STATE_ENTRY, trackTask } from "./odoo_tools/task-scope.ts";

const MAX_VERIFICATIONS = 3;
const verificationLimit = `odoo_verify reached its limit of ${MAX_VERIFICATIONS} calls this review. Reuse valid evidence and report unresolved checks for correction.`;
const MAX_IDLE_RUNS = 3;
import { featureBoundary } from "./odoo_tools/compaction.ts";

const LOG_DIR = path.resolve(
  process.env.ODOO_LOG_DIR || path.join(os.homedir(), "src", "odoo", "log"),
);
const SKILLS_DIR = path.resolve(
  process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi", "agent", "skills"),
);
const REVIEW_SKILL_MD = path.join(SKILLS_DIR, "odoo-review", "SKILL.md");
const ODOO_SKILLS_DIR = path.resolve(
  process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src", "odoo", "community", "skills"),
);
const REQUIREMENTS_SUFFIX = "_requirements.json";
const REQUIREMENTS_SCHEMA = path.join(SKILLS_DIR, "odoo-task-requirements", "requirements.schema.json");

function expand(p: string, cwd: string): string {
  if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
  return path.resolve(cwd, p);
}

function inputPath(input: Record<string, unknown>): string | undefined {
  const raw = input.path ?? input.file_path ?? input.filePath;
  return typeof raw === "string" && raw ? raw : undefined;
}

function isRequirementsFile(abs: string): boolean {
  return abs.startsWith(LOG_DIR + path.sep) && abs.endsWith(REQUIREMENTS_SUFFIX);
}

const TASKS = path.resolve(process.env.PI_ODOO_TASKS_DIR || path.join(os.homedir(), ".pi/agent/odoo-tasks"));
const taskFile = (id: string, name: string) => path.join(TASKS, id, name);
const managed = (file: string) => path.dirname(path.dirname(file)) === TASKS;
const sibling = (file: string, name: string) => path.join(path.dirname(file), name);
const reportFile = (file: string) => managed(file) ? sibling(file, "review.json") : file;

function checkFile(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new Error("Missing file " + file);
  if (!stat.isFile() || stat.nlink !== 1 || canonical(file) !== file) throw new Error("Use a regular, unlinked file at " + file);
}

// Scratch files are allowed even during review. A checkout under /tmp
// still follows addon scope. Reject dangling links that canonical() cannot resolve.
function isScratchFile(file: string, resolved: string): boolean {
  if (!file.startsWith("/tmp/") || !resolved.startsWith("/tmp/")) return false;
  for (let entry = file; !existsSync(entry); entry = path.dirname(entry)) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  for (let dir = path.dirname(resolved); dir !== "/tmp"; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) return false;
  }
  return true;
}

/** Files that are not "the work": logs and the requirements file, scratch, installed skills. */
function isCodeEdit(abs: string): boolean {
  if (abs.startsWith(LOG_DIR + path.sep)) return false;
  if (abs.startsWith(SKILLS_DIR + path.sep)) return false;
  if (abs.startsWith("/tmp/")) return false;
  return true;
}

// ---------------------------------------------------------- requirements file

interface Requirement {
  id: string;
  priority: "must" | "should";
  description: string;
  source: string;
  scope: { area: string; guidelines: string[] }[];
  checks: string[];
}

interface Verdict {
  id: string;
  passes: boolean;
  evidence: string;
}

interface Finding {
  ids: string[];
  file: string;
  line: number;
  defect: string;
  scenario: string;
  fix: string;
  guideline: string;
  revision: string;
}

interface Review {
  results: { verdicts: Verdict[]; findings: Finding[]; guidelinesRead: string[] };
}

interface Task {
  task: string;
  addons: string[];
  base: { branch: string; commit: string };
  requirements: Requirement[];
  changes: (string | { id: string; handoff: string })[];
  review: Review | null;
}

interface JsonSchema {
  $defs?: Record<string, JsonSchema>;
  $ref?: string;
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  minItems?: number;
  minimum?: number;
  uniqueItems?: boolean;
  pattern?: string;
  description?: string;
}

// Validate the keywords used by the shipped schema using Node built-ins.
function validate(value: unknown, schema: JsonSchema, root: JsonSchema, at = ""): void {
  const fail = (message: string): never => { throw new Error(`${at || "/"}: ${message}`); };
  if (schema.$ref) {
    const target = root.$defs?.[schema.$ref.replace(/^#\/\$defs\//, "")];
    if (!target) fail(`unknown schema reference ${schema.$ref}`);
    validate(value, target!, root, at);
    return;
  }
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (schema.minimum ?? -Infinity)) {
      fail(`must be an integer of at least ${schema.minimum}`);
    }
    return;
  }
  if (schema.type && ![schema.type].flat().includes(kind)) {
    fail(`must be ${[schema.type].flat().join(" or ")}`);
  }
  if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.join(", ")}`);
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) {
    fail(schema.description ?? `must match pattern ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) fail(`must have at least ${schema.minItems} entries`);
    if (schema.uniqueItems && new Set(value).size !== value.length) fail("duplicate entries");
    const items = schema.items;
    if (items) value.forEach((entry, index) => validate(entry, items, root, `${at}/${index}`));
  } else if (kind === "object") {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(record, key)) fail(`missing required field "${key}"`);
    }
    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(record)) {
      if (Object.hasOwn(properties, key)) validate(entry, properties[key], root, `${at}/${key}`);
      else if (schema.additionalProperties === false) fail(`unknown field "${key}"`);
    }
  }
}

let requirementsSchema: JsonSchema | undefined;

function validateTask(data: unknown, allowLegacy = false): Task {
  if (!requirementsSchema) {
    try {
      requirementsSchema = JSON.parse(readFileSync(REQUIREMENTS_SCHEMA, "utf8")) as JsonSchema;
    } catch (error) {
      throw new Error(`Cannot load the installed schema at ${REQUIREMENTS_SCHEMA}: ${errorMessage(error)}`);
    }
  }

  const task = data as Task;
  // Existing correction sessions carry an array of verdicts. Never accept it as a fresh report.
  if (allowLegacy && Array.isArray(task?.review?.results)) {
    validate({ ...task, review: null }, requirementsSchema, requirementsSchema);
    validate(task.review.results, { type: "array", items: { $ref: "#/$defs/verdict" } }, requirementsSchema);
  } else {
    validate(data, requirementsSchema, requirementsSchema);
  }
  addonRoot(task.addons, path.dirname(ODOO_SKILLS_DIR));
  const ids = new Set<string>();
  for (const requirement of task.requirements) {
    if (ids.has(requirement.id)) throw new Error(`Duplicate requirement ID: ${requirement.id}`);
    ids.add(requirement.id);
  }
  return task;
}

// Old sessions use one document. New tasks keep evidence outside the accepted plan.
function loadTask(file: string): Task {
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (managed(file)) {
    data.changes = JSON.parse(readFileSync(sibling(file, "progress.json"), "utf8"));
    data.review = JSON.parse(readFileSync(reportFile(file), "utf8"));
  }
  return data;
}

function parseTask(file: string): Task {
  return validateTask(loadTask(file));
}

function readPlan(file: string) {
  // A broken review must remain repairable without unlocking the planning fields.
  try {
    if (managed(file)) checkFile(file);
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (managed(file)) {
      if (data.review !== null || data.changes?.length !== 0) return;
      return validateTask(data);
    }
    return validateTask({ ...data, review: null });
  } catch {
    return undefined;
  }
}

function readTask(file: string): Task | undefined {
  try {
    return validateTask(loadTask(file), true);
  } catch {
    return undefined;
  }
}

function fileRevision(file: string) {
  // Detect both in-place saves and atomic replacements, even for identical JSON.
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function saveContract(file: string, data: unknown) {
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

function contractDigest(task: Task) {
  // Handoffs and verdicts are evidence, never acceptance criteria.
  const { task: title, addons, base, requirements } = task;
  return jsonDigest({ task: title, addons, base, requirements });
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

function checkScope(task: Task, previous?: Task): void {
  const known = new Set(previous?.requirements.flatMap(row => row.scope.map(item => item.area)));
  for (const { area } of task.requirements.flatMap(row => row.scope)) {
    if (known.has(area)) continue;
    if (/(?:^|[\s/])\.\.(?:\/|$)/.test(area)) throw new Error("Keep scope paths inside the task addon.");
    const file = areaFile(task.addons, area);
    if (!file || (existsSync(file) && !statSync(file).isFile())) {
      throw new Error("Use one file inside a declared contract addon per area. Prefix paths with the addon name for multiple addons.");
    }
  }
}

function checkPlanUpdate(previous: Task, next: Task): void {
  for (const field of ["task", "base", "addons"] as const) {
    if (jsonDigest({ value: previous[field] }) !== jsonDigest({ value: next[field] })) {
      throw new Error(`Keep contract field ${field} unchanged. Record discoveries in changes.`);
    }
  }
  const rows = new Map(next.requirements.map(row => [row.id, row]));
  for (const original of previous.requirements) {
    const row = rows.get(original.id);
    if (!row || row.description !== original.description || row.priority !== original.priority ||
        row.source !== original.source || original.checks.some(check => !row.checks.includes(check))) {
      throw new Error(`Keep contract requirement ${original.id} and its checks intact. Add new checks or a new ID.`);
    }
  }
  checkScope(next, previous);
}

function jsonDigest(data: object): string {
  const json = JSON.stringify(data, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}

// Use Pi's exact edit semantics, including multi-edit matching, without touching the plan.
async function previewEdit(file: string, input: EditToolInput): Promise<string> {
  let content = "";
  const tool = createEditTool(path.dirname(file), { operations: {
    access: async () => {},
    readFile: async () => readFileSync(file),
    writeFile: async (_path, text) => { content = text; },
  } });
  await tool.execute("preview", { ...input, path: file });
  return content;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultIndex(review: Review) {
  return new Map(review.results.verdicts.map((result) => [result.id, result]));
}

// ------------------------------------------------------------ the review

function reviewInstructions(recorded: boolean, file?: string) {
  const skill = readFileSync(REVIEW_SKILL_MD, "utf8").trim();
  if (!/^## Process$/m.test(skill)) throw new Error("Missing review process in " + REVIEW_SKILL_MD);
  const stage = recorded
    ? `Initial review.results saved. Resolve evidence gaps. Revise verdicts as needed.`
    : `Perform odoo-review ## Process yourself, IN ORDER, on this revision.
Scope → Map → Read → Rules pass → Merits pass → Report.
Contract scopes and prior reviews NEVER count as mapping or reading. Remap the diff and read every mapped section before either pass.
Save initial review.results AFTER both passes.`;
  return `Odoo review. Independently verify every acceptance check and record verdicts. NEVER fix code.
${stage}
For custom addons, skip stable policy and upstream sibling checks.
Audit ALL business logic and tests against approved requirements, including unchanged files.
Trace callers and overrides. Check ALL affected outcomes for regressions, including removals.
${file ? `Read ${sibling(file, "progress.json")}. Write ONLY ${reportFile(file)} as {"results":{"verdicts":[],"findings":[],"guidelinesRead":[]}}. Leave requirements.json untouched.` : "Contract file: write ONLY review.results."} One verdict per ID. Match each acceptance check to observable evidence.
FAIL affected IDs for unjustified custom logic, dead code, duplicate paths, speculative fallbacks or stale callers.
FAIL obsolete, duplicated or implementation-coupled tests, rule violations, unmet checks or missing, skipped or stale evidence.
Use odoo_verify after initial verdicts for missing suite evidence (max ${MAX_VERIFICATIONS} calls this review). Stop at the first failed stage, record the cause and return affected IDs for correction. Never rerun unchanged failures or recreate tests in the shell.
After saving initial verdicts, follow odoo-browser-tests for UI requirements. Run end-to-end tours, inspect the captured PNGs with describe_screenshot and verify saved records. A passing tour alone cannot prove a visible result.
When upgrade evidence is missing or invalidated, use odoo_migration prepare, upgrade and check from the shipped revision. Compare seeded records, XML IDs and permissions, including unrelated namesakes. Verify fresh installation separately.
Use this field order in the file ONLY.
verdicts: [{id, passes, evidence}]. Give expected and actual results.
findings: [{ids, file, line, defect, scenario, fix, guideline, revision}]. One per defect. Link ALL affected failed IDs. Every failed ID needs a finding. No defects → [].
Use a positive line number. Cite the exact guideline section or "judgement" for merits. revision = "diff" for changed code, otherwise the commit hash read.
guidelinesRead: ["skill/guidelines/file.md#section", ...]. Close with this list of EVERY section opened. Use identical references in findings.

Final reply after saving the report:
ANY failed ID → name failed IDs and blockers. STOP. Pi reopens them. NEVER claim completion.
ALL IDs pass and no findings → reply in 4 short lines, then STOP.
1. Review passed on <branch> at <commit>. <passed>/<total> requirements passed. No open findings.
2. Summarize the delivered business outcome.
3. Give verified test counts, skips and relevant UI or upgrade evidence. Flag limitations. NEVER invent results.
4. Give the working tree status and absolute contract path.
NEVER paste JSON, individual verdicts or the guideline list into chat.

${REVIEW_SKILL_MD}
${skill}`;
}

function reviewRequest(requirementsFile: string, related?: string[]): string {
  const request = `Read AGENTS.md and the full contract at ${requirementsFile}. Follow the system review instructions.`;
  return related?.length
    ? request + "\nCheck for regressions in IDs sharing revised files: " + related.join(", ") + ". Review ALL IDs."
    : request;
}

function list(items: string[], cap = 25): string {
  return items.slice(0, cap).join("; ") + (items.length > cap ? `; ... (+${items.length - cap} more)` : "");
}

function checkReview(file: string, revisionAtRequest: string | undefined, staleReviews: string[]): {
  problems: string[]; task?: Task; review?: Review;
} {
  const problems: string[] = [];
  let task: Task;
  try {
    task = parseTask(file);
  } catch (error) {
    problems.push(`Repair ${reportFile(file)} using the requirements schema. ${errorMessage(error)}`);
    return { problems };
  }
  const { review } = task;
  if (!revisionAtRequest || !review || fileRevision(reportFile(file)) === revisionAtRequest || staleReviews.includes(jsonDigest(review))) {
    problems.push("Resume the requested odoo-review. Save fresh review.results for each requirement.");
    return { problems, task };
  }

  const ids = new Set(task.requirements.map(({ id }) => id));
  const results = resultIndex(review);
  const missing = task.requirements.filter(({ id }) => !results.has(id)).map(({ id }) => id);
  const unknown = [...results.keys()].filter((id) => !ids.has(id));
  if (results.size !== review.results.verdicts.length) problems.push("review.results has duplicate requirement IDs.");
  if (unknown.length) problems.push(`review.results has unknown IDs: ${list(unknown)}.`);
  if (missing.length) problems.push(`review.results is missing requirement IDs: ${list(missing)}.`);

  const { findings, guidelinesRead } = review.results;
  const covered = new Set<string>();
  for (const [index, finding] of findings.entries()) {
    const label = `review.results.findings[${index}]`;
    if (finding.guideline !== "judgement" && !guidelinesRead.includes(finding.guideline)) {
      problems.push(`${label}: cite a section in guidelinesRead or use judgement.`);
    }
    for (const id of finding.ids) {
      if (!results.has(id)) problems.push(`${label}: missing verdict for ${id}.`);
      else if (results.get(id)!.passes) problems.push(`${label}: ${id} passes but appears in a finding. Reconcile the verdict and affected IDs against the evidence.`);
      covered.add(id);
    }
  }
  for (const [id, verdict] of results) {
    if (!verdict.passes && !covered.has(id)) problems.push(`Missing finding for failed ID ${id}.`);
  }
  return { problems, task, review };
}

// ------------------------------------------------------- task state

const numbered = (items: string[]) => items.map((p, i) => `${i + 1}. ${p}`).join("\n");

const nextSteps = (steps: string[]) =>
  `Next steps, highest priority first:\n${numbered(steps)}`;

const HANDOFF_MAX_LENGTH = 1000;
const HANDOFF_FORMAT =
  "Reply with ONE of these lines.\n" +
  `Handoff: <outcome + evidence, max ${HANDOFF_MAX_LENGTH} characters>\n` +
  "Blocked: <unresolved check and cause>";

const MISSING_REQUIREMENTS = "Missing task contract. Stop work. Report changes and gaps.";

// ------------------------------------------------------------ extension

type TaskLifecycle =
  | { status: "open" }
  | { status: "complete"; file: string; reviewDigest: string }
  | { status: "reopened"; file: string; staleReviews: string[] };

interface Work {
  pending: string[];
  handoff?: string;
  committed?: boolean;
  failureCounts?: Record<string, number>;
  findings?: Review["results"];
  related?: string[];
}

function correctionCounts(findings: Finding[], previous: Record<string, number> = {}) {
  const counts: Record<string, number> = {};
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ")
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?\b/g, "<timestamp>")
    .replace(/\b(id[=: ]+)\d+\b/gi, "$1<id>");
  for (const { ids, file, scenario, defect } of findings) {
    for (const id of ids) {
      const key = jsonDigest({ id, file, scenario: normalize(scenario), defect: normalize(defect) });
      counts[key] = (previous[key] ?? 0) + 1;
    }
  }
  return counts;
}

// The full digest still protects the saved contract. Only business changes
// invalidate completed work. File overlap is a review hint, never a dependency.
function revisedWork(previous: Task, current: Task, work: Work): Work {
  const old = new Map(previous.requirements.map(row => [row.id, row]));
  const unfinished = new Set(work.pending);
  const pending: string[] = [];
  const areas = new Set<string>();
  const mark = (row: Requirement) => row.scope.forEach(item => areas.add(item.area));
  for (const row of current.requirements) {
    const prior = old.get(row.id);
    old.delete(row.id);
    if (!prior || prior.description !== row.description || prior.priority !== row.priority ||
        JSON.stringify(prior.checks) !== JSON.stringify(row.checks)) {
      if (prior) mark(prior);
      mark(row);
      pending.push(row.id);
    } else if (unfinished.has(row.id)) {
      pending.push(row.id);
    }
  }
  for (const removed of old.values()) mark(removed);
  const queued = new Set(pending);
  const related = current.requirements
    .filter(row => !queued.has(row.id) && (work.related?.includes(row.id) ||
      row.scope.some(item => areas.has(item.area))))
    .map(row => row.id);
  return {
    ...work, pending, related,
    committed: pending.length > 0 && pending[0] === work.pending[0] && work.committed,
    findings: pending.some(id => unfinished.has(id)) ? work.findings : undefined,
    handoff: work.pending.length ? work.handoff : undefined,
  };
}

interface GateState {
  owner?: string;
  id?: string;
  rejection?: { reason: string; count: number };
  reviewing?: boolean;
  verificationCalls?: number;
  revisionAtRequest?: string;
  reviewAtRequest?: string;
  planning?: boolean;
  dispatch?: boolean;
  work?: Work;
  codeEdited?: boolean;
  requirementsTouched?: boolean;
  editedDirs?: string[];
  task?: TaskLifecycle;
  plan?: { file: string; digest: string; base?: string; addons: string[] };
}

export default function (pi: ExtensionAPI) {
  let seq = 0;
  let lastEdit = 0; // 0 = no code edited
  let requirementsTouched = false; // the agent wrote a requirements file
  let reviewRequested = false;
  let verificationCalls = 0;
  let revisionAtRequest: string | undefined;
  let missingReported = false;
  let editSnapshot = -1; // last successful code edit at the previous gate run
  const problemRetries = new Map<string, number>();
  let stalledReported = false;
  const editedDirs = new Set<string>();
  let task: TaskLifecycle = { status: "open" };
  let reviewAtRequest: string | undefined;
  let work: Work | undefined;
  let dispatch = false;
  let plan: GateState["plan"];
  // The trusted body is available on reload only when the saved digest matches.
  let acceptedPlan: Task | undefined;
  let lastPlanRevision: string | undefined;
  let planningActive = false;
  let confirmation: { revision?: string } | undefined;
  const plannedWrites = new Map<string, { file: string; digest: string }>();

  let sessionId: string;
  let blocked: string | undefined;
  // Existing tasks keep their original directory through completion.
  let id: string | undefined;
  let rejection: GateState["rejection"];
  const contract = () => id ? taskFile(id, "requirements.json") : plan!.file;
  const draft = () => id && plan ? taskFile(id, "draft.json") : contract();
  const planningPrompt = () => planningRule + "\nEdit ONLY the current contract draft at " + draft();
  const persist = () => {
    const state: GateState = {
      owner: sessionId, id, rejection, reviewing: reviewRequested, verificationCalls, revisionAtRequest, reviewAtRequest,
      planning: planningActive,
      dispatch,
      codeEdited: lastEdit > 0,
      requirementsTouched,
      editedDirs: [...editedDirs],
      task,
      plan,
      work: structuredClone(work),
    };
    pi.appendEntry<GateState>(STATE_ENTRY, state);
  };

  function newWorkspace(source?: string) {
    const next = sessionId;
    mkdirSync(path.join(TASKS, next), { recursive: true, mode: 0o700 });
    if (source && existsSync(source)) {
      checkFile(source);
      writeFileSync(taskFile(next, "requirements.json"), readFileSync(source), { mode: 0o600, flag: "wx" });
    }
    id = next;
  }

  const markComplete = (file: string, review: Review) => {
    task = { status: "complete", file, reviewDigest: jsonDigest(review) };
    persist();
  };

  const feature = featureBoundary();
  const resetReview = () => {
    feature.reset();
    reviewRequested = false;
    verificationCalls = 0;
    revisionAtRequest = undefined;
    reviewAtRequest = undefined;
    missingReported = false;
    editSnapshot = -1;
    problemRetries.clear();
    stalledReported = false;
  };

  const clearSkillInvocation = () => {
    planningActive = false;
    plannedWrites.clear();
  };

  const checkPlanWrite = (file: string, next: Task, authorized: boolean) => {
    if (next.review !== null) throw new Error("Set review to null when writing a new or revised contract.");
    const sameFile = plan?.file === file;
    const previous = sameFile ? acceptedPlan : undefined;
    if (authorized) {
      const target = plan?.addons;
      if (target && JSON.stringify(next.addons) !== JSON.stringify(target)) {
        throw new Error(`This task targets ${target.join(", ")}. Keep the addons and their order unchanged.`);
      }
      checkScope(next);
    } else if (previous) {
      checkPlanUpdate(previous, next);
    } else if (contractDigest(next) !== plan?.digest) {
      throw new Error("Restore the original contract before updating the plan.");
    }
  };

  const pinPlan = (file: string, current: Task) => {
    if (!work || !acceptedPlan || plan?.file !== file ||
        jsonDigest(current.base) !== jsonDigest(acceptedPlan.base)) {
      work = { pending: current.requirements.map(row => row.id) };
      dispatch = true;
      resetReview();
    } else {
      const revised = revisedWork(acceptedPlan, current, work);
      if (JSON.stringify(revised.pending) !== JSON.stringify(work.pending)) {
        dispatch = true;
        resetReview();
      }
      work = revised;
    }
    requirementsTouched = true;
    plan = { file, digest: contractDigest(current), base: current.base.commit, addons: current.addons };
    acceptedPlan = current;
    lastPlanRevision = fileRevision(file);
    if (task.status === "reopened") task = { ...task, file };
  };

  // A shell command can bypass edit/write previews. Recover from the gate's
  // saved findings, never from the version the command just wrote.
  const restoreFindings = () => {
    if (planningActive || reviewRequested || !plan || !work?.pending.length) return;
    if (id) {
      const file = reportFile(plan.file);
      const expected = work.findings ? { results: work.findings } : null;
      try {
        if (jsonDigest({ report: JSON.parse(readFileSync(file, "utf8")) }) === jsonDigest({ report: expected })) return;
      } catch { /* Restore invalid reports from the correction queue. */ }
      saveContract(file, expected);
      return true;
    }
    const revision = fileRevision(plan.file);
    if (!revision) return;
    let current: Task;
    try {
      current = JSON.parse(readFileSync(plan.file, "utf8"));
    } catch {
      return; // A malformed contract still fails the handoff checks.
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) return;

    if (work.findings) {
      if (current.review && jsonDigest(current.review.results ?? []) === jsonDigest(work.findings)) return;
      current.review = { ...current.review, results: work.findings };
    } else {
      if (current.review === null) return;
      current.review = null;
    }
    if (fileRevision(plan.file) !== revision) return;
    saveContract(plan.file, current);
    return true;
  };

  // Outside planning, scripts can only make ordinary in-scope updates.
  const syncPlan = () => {
    if (planningActive || id) return;
    if (!plan || task.status === "complete") return;
    const revision = fileRevision(plan.file);
    if (revision === lastPlanRevision) return;
    const current = readTask(plan.file);
    if (!current || current.review !== null) return;
    if (acceptedPlan && contractDigest(current) === plan.digest) {
      lastPlanRevision = revision;
      return;
    }
    try {
      checkPlanWrite(plan.file, current, false);
    } catch (error) {
      return errorMessage(error);
    }
    pinPlan(plan.file, current);
    persist();
  };

  const restore = (ctx: ExtensionContext) => {
    confirmation = undefined;
    seq = lastEdit = 0;
    requirementsTouched = false;
    editedDirs.clear();
    resetReview();
    clearSkillInvocation();
    const entry = ctx.sessionManager.getBranch()
      .findLast(e => e.type === "custom" && e.customType === STATE_ENTRY);
    sessionId = ctx.sessionManager.getSessionId();
    let saved = entry?.type === "custom" ? entry.data as GateState | undefined : undefined;
    blocked = undefined;
    // Pi copies custom entries on fork and clone. Older entries predate owner.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) {
      blocked = "Invalid Pi session ID. Start a new session with /new.";
    } else if (saved && (saved.owner ? saved.owner !== sessionId : ctx.sessionManager.getHeader()?.parentSession)) {
      blocked = "This contract belongs to another Pi session. Use /resume for the original task or /new for unrelated work.";
    } else if (!saved?.id && !saved?.plan && existsSync(path.join(TASKS, sessionId))) {
      blocked = "This session already has a contract. Return to its task branch with /tree or use /new.";
    }
    if (blocked) saved = undefined;
    id = saved?.id;
    rejection = saved?.rejection;
    if (id && saved?.reviewing) {
      reviewRequested = true;
      verificationCalls = saved.verificationCalls ?? 0;
      revisionAtRequest = saved.revisionAtRequest;
      reviewAtRequest = saved.reviewAtRequest;
    }
    if (saved?.codeEdited) lastEdit = ++seq;
    requirementsTouched = saved?.requirementsTouched === true;
    for (const dir of saved?.editedDirs ?? []) editedDirs.add(dir);

    task = saved?.task ?? { status: "open" };
    plan = saved?.plan;
    work = structuredClone(saved?.work);
    planningActive = saved?.planning === true;
    dispatch = saved?.dispatch === true;
    const restored = plan && readPlan(plan.file);
    acceptedPlan = restored && contractDigest(restored) === plan?.digest ? restored : undefined;
    if (id && plan) {
      try {
        if (plan.file !== contract() || !acceptedPlan) throw new Error("Missing, invalid or changed contract. Restore the accepted file and reload.");
        // A reload during revision keeps the unfinished draft.
        if (planningActive && !existsSync(draft())) saveContract(draft(), acceptedPlan);
      } catch (error) {
        blocked = "Stop. Cannot restore the accepted contract at " + contract() + ": " + errorMessage(error);
        ctx.ui?.notify?.(blocked, "error");
        return;
      }
    }
    lastPlanRevision = plan && fileRevision(plan.file);
    // Upgrade an interrupted planning session without overwriting its log file.
    if (planningActive && !id) {
      newWorkspace(plan?.file);
      plan = undefined;
      acceptedPlan = undefined;
      work = undefined;
      dispatch = false;
      persist();
    }
  };

  const { active: inTask } = trackTask(pi, {
    reset: restore,
    user(planning) {
      confirmation = undefined;
      if (blocked) return;
      if (planningActive) return;
      if (work && (planning || stalledReported)) delete work.failureCounts;
      if (!planning) {
        // Steering keeps the current assignment, commit tracking and review evidence.
        if (stalledReported) {
          stalledReported = false;
          problemRetries.clear();
        }
        return;
      }
      resetReview();
      if (task.status === "complete") {
        task = { status: "reopened", file: task.file, staleReviews: [task.reviewDigest] };
      }
      if (!plan && !id) newWorkspace();
      if (id && plan && acceptedPlan) saveContract(draft(), acceptedPlan);
      rejection = undefined;
      planningActive = true;
      dispatch = false;
      persist();
    },
  });

  pi.registerTool({
    name: "odoo_confirm_plan", label: "Confirm requirements", exposure: "direct", executionMode: "sequential",
    description: "Confirm the current draft for validation at turn end. Use only after resolving all questions.",
    parameters: Type.Object({}),
    async execute() {
      if (!inTask() || !planningActive || blocked) throw new Error("Requires active planning.");
      confirmation = { revision: fileRevision(draft()) };
      return { content: [{ type: "text", text: "End this turn. Pi will validate the draft." }], details: {} };
    },
  });

  const inReview = () => inTask() && reviewRequested && task.status !== "complete";
  const implementing = () => inTask() && !!plan && !planningActive && !inReview() && task.status !== "complete";
  const reviewBlockers = () => {
    if (!plan) return ["Missing accepted task plan."];
    const { problems, task: saved } = checkReview(plan.file, revisionAtRequest, staleReviews());
    if (saved && contractDigest(saved) !== plan.digest) {
      problems.unshift("Restore the approved contract. Change only review.results.");
    }
    return problems;
  };

  // Pi can compact and continue within one run. Project each request separately
  // so the next assignment and the final reviewer get the right declarations.
  // Project onto the first system message on every request, including turns
  // continued by compaction. No assignment text is persisted in the transcript.
  let cached: { row: Requirement; text: string } | undefined;
  pi.on("context_with_system", ({ messages }) => {
    const row = inTask() && !planningActive && !dispatch && !reviewRequested && task.status !== "complete"
      ? acceptedPlan?.requirements.find(item => item.id === work?.pending[0]) : undefined;
    if (cached?.row !== row) cached = undefined;
    if (row && !cached) {
      try {
        cached = { row, text: assignmentGuidelines(row) };
      } catch {
        cached = { row, text: "Stop implementation. The assigned guideline references cannot be resolved. Report the contract or installation problem." };
      }
    }
    const reviewing = inReview();
    const prompt = blocked && inTask() ? blocked : reviewing ? reviewInstructions(reviewBlockers().length === 0, id ? plan?.file : undefined)
      : inTask() && planningActive ? planningGuidelines() + "\nEdit ONLY this draft: " + draft() : cached?.text;
    const phase = reviewing ? "review" : implementing() ? "implementation" : inTask() && planningActive ? "planning" : undefined;
    const hidden = (name: string) => (phase !== "planning" && name === "odoo_confirm_plan") ||
      (!reviewing && name === "odoo_verify") ||
      (phase && name === "odoo_test") ||
      (phase === "implementation" && name !== "odoo_source" && !!implementationBlock(name));
    const available = new Set<string>();
    // Replay Pi's tool deltas before describing the current set. A reload may
    // have removed a tool that still appears in the original system message.
    for (const message of messages) {
      if (message.role !== "system") continue;
      for (const tool of message.toolsRemoved ?? []) available.delete(tool.name);
      for (const tool of message.toolsAdded ?? []) if (!hidden(tool.name)) available.add(tool.name);
    }
    const guide = phase && taskTools(phase, available);
    const header: Record<string, string> = {};
    if (prompt) header.odoo_assignment = prompt;
    if (guide) header.odoo_tools = guide;
    let first = true;
    const projected: typeof messages = messages.map(message => {
      if (message.role !== "system") return message;
      const sections = { ...message.sections };
      delete sections.odoo_assignment;
      delete sections.odoo_tools;
      if (phase) {
        // Remove defaults from every patch, including those replayed after /reload.
        // AGENTS.md already maps Odoo skills to their tasks.
        for (const key of ["preamble", "docs", "model", "skills", "tools", "rules"]) delete sections[key];
      } else {
        for (const key of ["tools", "rules"]) {
          if (sections[key]) sections[key] = sections[key].split("\n").filter(line => !line.split(/\W+/).some(hidden)).join("\n");
        }
      }
      const current = first ? { ...header, ...sections } : sections;
      first = false;
      const toolsAdded = message.toolsAdded?.filter(tool => !hidden(tool.name)).map(tool => {
        if (!phase || phase === "review") return tool;
        if (tool.name === "odoo_shell") {
          return { ...tool, description: "Read-only ORM probe. Use env and print. Never commit, write files or trigger external effects." };
        }
        if (phase !== "implementation" || tool.name !== "odoo_source") return tool;
        const properties = (tool.parameters as { properties?: { addons: object; action?: { enum: string[] } } })?.properties;
        if (!Array.isArray(properties?.action?.enum)) return tool;
        const choices = properties.action.enum.filter(name => !implementationBlock(tool.name, name));
        const action = { ...properties.action, enum: choices, description: "Choose one action." };
        return { ...tool, parameters: { ...tool.parameters, properties: { addons: properties.addons, action } } };
      });
      return { ...message, sections: current, toolsAdded, toolsRemoved: message.toolsRemoved?.filter(tool => !hidden(tool.name)) };
    });
    if (first && prompt) projected.unshift({ role: "system", content: "", sections: header, timestamp: Date.now() });
    return { messages: projected };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (blocked && inTask()) return { block: true, reason: blocked };
    const raw = inputPath(event.input as Record<string, unknown>);
    if (planningActive) {
      if (["read", "ls", "grep", "find", "bash"].includes(event.toolName)) return;
      if (event.toolName.startsWith("odoo_") && event.toolName !== "odoo_verify") return;
      if (!inTask() || !raw || (event.toolName !== "write" && event.toolName !== "edit")) {
        return { block: true, reason: planningPrompt() };
      }
      const file = expand(raw, ctx.cwd);
      const existing = lstatSync(file, { throwIfNoEntry: false });
      if (file !== draft() || (existing && (!existing.isFile() || existing.nlink !== 1))) {
        return { block: true, reason: planningPrompt() };
      }
      return;
    }
    if (implementing()) {
      const reason = implementationBlock(event.toolName, (event.input as { action?: string })?.action);
      if (reason) return { block: true, reason };
      if (event.toolName === "bash" && plan) {
        if (typeof event.input.command !== "string") return { block: true, reason: "Missing Bash command." };
        try {
          event.input.command = implementationCommand(event.input.command, plan.addons, plan.file);
        } catch (error) {
          return { block: true, reason: errorMessage(error) };
        }
      }
      if (event.toolName === "edit" || event.toolName === "write") {
        if (!raw) return { block: true, reason: "Missing target path." };
        const target = expand(raw, ctx.cwd);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (canonical(target) !== target || (stat && (!stat.isFile() || stat.nlink !== 1)) ||
            /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(raw)) {
          return { block: true, reason: "Edit only regular, unlinked files in contract addons or /tmp." };
        }
        for (let dir = path.dirname(target); !existsSync(dir); dir = path.dirname(dir)) {
          if (lstatSync(dir, { throwIfNoEntry: false })) return { block: true, reason: "Edit only through real directories." };
        }
      }
    }
    if (event.toolName === "odoo_verify") {
      if (!inReview()) return { block: true, reason: "Full verification requires managed review." };
      if (verificationCalls >= MAX_VERIFICATIONS) return { block: true, reason: verificationLimit };
      const problems = reviewBlockers();
      if (problems.length) return { block: true, reason: "Resolve before testing:\n" + numbered(problems) };
    }
    if (!inTask()) return;
    if (event.toolName === "bash" && plan && work?.pending.length && !dispatch) {
      const dir = plan.addons[0];
      feature.begin(existsSync(dir) ? dir : path.dirname(dir));
    }
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    if (!raw) return;
    const file = expand(raw, ctx.cwd);
    if (id && plan && file === reportFile(plan.file) && inReview()) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat || (stat.isFile() && stat.nlink === 1)) return;
      return { block: true, reason: "Restore the regular review.json file." };
    }
    if (id && (isRequirementsFile(file) || file.startsWith(TASKS + path.sep))) {
      return { block: true, reason: "Accepted contract locked. Revise via /skill:odoo-task-requirements." };
    }
    if (!isRequirementsFile(file)) {
      const targets = plan?.addons ?? acceptedPlan?.addons;
      if (targets) {
        const resolved = canonical(file);
        const owner = addonDirectory(resolved);
        if (!owner && isScratchFile(file, resolved)) return;
        if ((owner && !targets.includes(owner)) || !targets.some(dir => resolved.startsWith(dir + path.sep))) {
          return { block: true, reason: `Edit only ${targets.join(", ")} or scratch files under /tmp. All else read-only.` };
        }
      }
      return;
    }
    syncPlan();
    const beforePreview = plan;
    try {
      const text = event.toolName === "edit"
        ? await previewEdit(file, event.input as EditToolInput)
        : (event.input as WriteToolInput).content;
      if (plannedWrites.size || plan !== beforePreview) {
        return { block: true, reason: "Another contract write is in progress or just finished. Reread the file first." };
      }
      const next = JSON.parse(text) as Task;
      const digest = contractDigest(next);
      if (!reviewRequested && work?.pending.length &&
          jsonDigest({ results: next.review?.results }) !== jsonDigest({ results: work.findings })) {
        return { block: true, reason: "Leave the contract to Pi. Keep the recorded findings intact." };
      }
      if (next.review !== null && plan?.file === file && plan.digest === digest) {
        if (reviewRequested) return;
        // Progress updates after a correction commit can carry the previous findings forward.
        const prior = readTask(file)?.review;
        if (prior && jsonDigest(prior) === jsonDigest(next.review)) {
          validateTask(next, true);
          return;
        }
      } else if (reviewRequested && next.review !== null) {
        return { block: true, reason: "Keep the contract intact when submitting verdicts. Set review to null before adding checks or requirements." };
      }
      if (plan?.file !== file) {
        return { block: true, reason: "Keep the original contract file. A new task requires the injected odoo-task-requirements skill." };
      }
      validateTask(next);
      checkPlanWrite(file, next, false);
      plannedWrites.set(event.toolCallId, { file, digest });
    } catch (error) {
      return { block: true, reason: `Repair the proposed requirements JSON using ${REQUIREMENTS_SCHEMA}. ${errorMessage(error)}` };
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (blocked || !inTask()) return;
    if (id && plan && acceptedPlan && event.toolName === "bash" && fileRevision(plan.file) !== lastPlanRevision) {
      const current = readPlan(plan.file);
      if (!current || jsonDigest(current) !== jsonDigest(acceptedPlan)) {
        saveContract(plan.file, acceptedPlan);
        ctx.ui?.notify?.("Restored accepted requirements. Request a revision to change them.", "warning");
      }
      lastPlanRevision = fileRevision(plan.file);
    }
    if (planningActive) return;
    const target = inputPath(event.input as Record<string, unknown>);
    if (id && target && expand(target, ctx.cwd).startsWith(TASKS + path.sep)) return;
    if (plan && (id || fileRevision(plan.file) !== lastPlanRevision) && restoreFindings()) {
      ctx.ui?.notify?.("Restored protected contract results.", "warning");
    }
    if (event.toolName === "bash") {
      if (!plan) return;
      const revision = fileRevision(plan.file);
      if (event.isError) {
        // A later read-only command must not adopt a partially written plan.
        lastPlanRevision = revision;
        return;
      }
      const problem = syncPlan();
      if (problem) ctx.ui?.notify?.(problem, "warning");
      return;
    }
    const write = plannedWrites.get(event.toolCallId);
    plannedWrites.delete(event.toolCallId);
    if (event.isError) return;
    const raw = inputPath(event.input as Record<string, unknown>);
    if (raw) {
      const abs = expand(raw, ctx.cwd);
      if (event.toolName === "edit" || event.toolName === "write") {
        let changed = false;
        if (isRequirementsFile(abs)) {
          const saved = readTask(abs);
          if (write && saved?.review === null && write.file === abs && write.digest === contractDigest(saved)) {
            pinPlan(abs, saved);
            changed = true;
          }
          if (!requirementsTouched) changed = true;
          requirementsTouched = true;
        }
        if (isCodeEdit(abs)) {
          if (lastEdit === 0) changed = true;
          lastEdit = ++seq;
          const dir = path.dirname(abs);
          if (!editedDirs.has(dir)) {
            editedDirs.add(dir);
            changed = true;
          }
        }
        if (changed) persist();
      }
    }
  });

  const inFlight = () => task.status === "reopened" || lastEdit > 0 || requirementsTouched;
  const reposEdited = (fallbackCwd?: string) => {
    const roots = new Set<string>();
    for (const dir of plan?.addons ?? []) {
      const root = addonRepo(dir);
      if (root) roots.add(root);
    }
    for (const dir of editedDirs) {
      const root = repoRoot(dir);
      if (root) roots.add(root);
    }
    if (!roots.size && fallbackCwd) {
      const root = repoRoot(fallbackCwd);
      if (root) roots.add(root);
    }
    return roots;
  };

  const currentFile = () => {
    const file = plan?.file ?? (task.status !== "open" ? task.file : undefined);
    return file && existsSync(file) ? file : undefined;
  };
  function claimVerification() {
    if (verificationCalls >= MAX_VERIFICATIONS) throw new Error(verificationLimit);
    verificationCalls++;
    persist();
  }

  // Share the last accepted scope without making a file read a tool prerequisite.
  pi.events.on(REVIEW_CONTEXT, data => {
    if (!inTask() || !plan) return;
    const { addons, file: protectedPlan, base = acceptedPlan?.base.commit } = plan;
    (data as ReviewRequest).resolve = (selected, cwd) => {
      if (selected.some(dir => !addons.includes(dir))) {
        throw new Error(`This task targets ${addons.join(", ")}. Use only declared addon paths.`);
      }
      const testing = id && base && !planningActive ? { directory: path.join(TASKS, id), addons, base } : undefined;
      return { addons, base, testing, implementing: implementing(), protectedPlan, roots: reposEdited(cwd), claimVerification: inReview() && !reviewBlockers().length ? claimVerification : undefined };
    };
  });

  const staleReviews = () => {
    if (task.status !== "reopened") return [];
    return reviewAtRequest ? [...task.staleReviews, reviewAtRequest] : task.staleReviews;
  };

  // Show the whole sequence in one turn. Only observed blockers affect completion and retries.
  const reviewFollowUp = (roots: Set<string>, requirementsFile: string) => {
    const { problems, task: current, review } = checkReview(requirementsFile, revisionAtRequest, staleReviews());
    const changedContract = current && contractDigest(current) !== plan?.digest;
    if (changedContract) {
      problems.unshift("Restore the original contract. Set review to null before adding checks or requirements.");
    }
    if (!acceptedPlan) problems.push("Restore the accepted business contract.");
    if (!current || changedContract) return { problems, review };

    // Preserve the managed workspace boundary independently of the review verdict.
    try {
      const outside = changedSince(roots, current.base.commit).some(({ root, file }) => {
        const abs = path.join(root, file);
        const owner = addonDirectory(abs, root);
        return (owner && !current.addons.includes(owner)) ||
          !current.addons.some(dir => abs.startsWith(dir + path.sep));
      });
      if (outside) problems.push(`Keep changes within ${current.addons.join(", ")}. Check the diff from base.commit and preserve unrelated work.`);
    } catch (error) {
      problems.push(errorMessage(error));
    }
    return { problems, review };
  };

  function startReview(entries: SessionBoundaryDraft[], requirementsFile: string) {
    clearSkillInvocation();
    revisionAtRequest = fileRevision(reportFile(requirementsFile));
    reviewRequested = true;
    if (task.status === "reopened") {
      const prior = readTask(requirementsFile)?.review;
      if (prior) reviewAtRequest = jsonDigest(prior);
    }
    persist();
    return {
      entries: [
        ...entries,
        { type: "compaction" as const, firstKeptEntryId: null, summary: "Review the task independently." },
        { type: "custom_message" as const, customType: "review-gate", content: reviewRequest(requirementsFile, work?.related), display: true },
      ],
      continue: true,
    };
  }

  pi.on("agent_before_settle", async (event, ctx) => {
    if (blocked || !inTask() || task.status === "complete") return undefined;
    if (planningActive) {
      const confirmed = confirmation;
      confirmation = undefined;
      if (!confirmed || event.outcome !== "completed" || ctx.signal?.aborted ||
          event.continue || event.context.pendingMessages.length) return;
      const file = contract();
      const candidate = draft();
      try {
        if (confirmed.revision !== fileRevision(candidate)) throw new Error("Draft changed after confirmation.");
        checkFile(candidate);
        const current = validateTask(JSON.parse(readFileSync(candidate, "utf8")));
        checkPlanWrite(file, current, true);
        const root = addonRoot(current.addons, path.dirname(ODOO_SKILLS_DIR));
        if (git(root, ["cat-file", "-e", current.base.commit + "^{commit}"]) === undefined)
          throw new Error("Unknown base.commit in " + root);
        validateGuidelines(current.requirements);
        if (id) {
          if (current.changes.length) throw new Error("Keep changes empty. Pi stores progress separately.");
          const history = taskFile(id, "progress.json");
          if (!existsSync(history)) saveContract(history, []);
          saveContract(reportFile(file), null);
          if (candidate !== file) renameSync(candidate, file);
        }
        pinPlan(file, current);
        rejection = undefined;
      } catch (error) {
        const reason = errorMessage(error);
        const count = rejection?.reason === reason ? rejection.count + 1 : 1;
        rejection = { reason, count };
        persist();
        const content = "PLAN_REJECTED " + candidate + "\n" + reason;
        if (count >= 3) {
          ctx.ui?.notify?.(content + "\nThree identical failures. Planning paused.", "warning");
          return;
        }
        return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
          content: content + "\nRepair the draft, reread it and call odoo_confirm_plan.", display: true }], continue: true };
      }
      if (work?.pending.length) return assign(event.entries);
      dispatch = false;
      return startReview(event.entries, file);
    }
    if (stalledReported) return undefined;
    if (!inFlight()) return undefined; // nothing started: questions and read-only work are never held
    if (event.outcome !== "completed") return undefined; // errors/aborts are hard exits (provider errors: auto-recover.ts)

    const requirementsFile = currentFile();
    if (!requirementsFile) {
      if (missingReported) return undefined; // already told the human: let the agent finish
      missingReported = true;
      ctx.ui?.notify?.(
        "require-review-gate: no task requirements file; the review gate did not run",
        "warning",
      );
      return {
        entries: [
          ...event.entries,
          { type: "custom_message", customType: "review-gate", content: MISSING_REQUIREMENTS, display: true },
        ],
        continue: true,
      };
    }

    restoreFindings();
    syncPlan();
    if (work?.pending.length) {
      const saved = readPlan(requirementsFile);
      if (!acceptedPlan || !saved || contractDigest(saved) !== plan?.digest) {
        stalledReported = true;
        return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
          content: "Restore the original contract. Report the conflicting changes and stop.", display: true }], continue: true };
      }
      if (dispatch) return assign(event.entries);
      return; // A blocker or missing handoff never advances the queue.
    }
    if (!reviewRequested) {
      return startReview(event.entries, requirementsFile);
    }

    const { problems, review } = reviewFollowUp(reposEdited(ctx.cwd), requirementsFile);
    if (!problems.length && review) {
      const results = resultIndex(review);
      const pending = acceptedPlan!.requirements.map(row => row.id).filter(id => !results.get(id)!.passes);
      if (pending.length) {
        const failureCounts = correctionCounts(review.results.findings, work?.failureCounts);
        if (Object.values(failureCounts).every(count => count > MAX_IDLE_RUNS)) {
          stalledReported = true;
          return { entries: [...event.entries, { type: "custom_message" as const, customType: "review-gate",
            content: `Review gate stalled. All remaining findings persisted through ${MAX_IDLE_RUNS} correction rounds. Report failures. Stop.`, display: true }], continue: true };
        }
        work = { pending, failureCounts, findings: review.results };
        resetReview();
        return assign(event.entries);
      }
      markComplete(requirementsFile, review);
      return;
    }

    const problemKey = JSON.stringify([...problems].sort());
    if (editSnapshot !== lastEdit) problemRetries.clear();
    editSnapshot = lastEdit;
    const idleRuns = (problemRetries.get(problemKey) ?? -1) + 1;
    problemRetries.set(problemKey, idleRuns);
    if (idleRuns >= MAX_IDLE_RUNS) {
      stalledReported = true;
      const content = `Review gate stalled. Task open.\n\n` +
        `Unchanged after ${idleRuns} retries.\n\n` +
        `Unresolved:\n${numbered(problems)}\n\n` +
        `Stop. Report blockers and gaps. ` +
        `Keep requirements intact. Await follow-up.`;
      ctx.ui?.notify?.(
        `require-review-gate: review stalled; task remains open. ${problems.join(" | ").slice(0, 400)}`,
        "warning",
      );
      return {
        entries: [...event.entries, { type: "custom_message", customType: "review-gate", content, display: true }],
        continue: true,
      };
    }
    return {
      entries: [...event.entries, { type: "custom_message" as const, customType: "review-gate", content: nextSteps(problems), display: true }],
      continue: true,
    };
  });

  pi.on("agent_settled", () => plannedWrites.clear());

  // Old handoffs can include instructions from a previous stage.
  const assignmentEvidence = (text: string) => text
    .replace(/\b(?:odoo_verify|odoo-review) failed:\s*/gi, "")
    .split(/\n|(?<=[.!?])\s+/)
    .filter(line => !/\b(?:odoo_verify|review[- ]gate|review\.results)\b/i.test(line))
    .join(" ").trim();

  const resumeText = () => {
    const row = acceptedPlan?.requirements.find(r => r.id === work?.pending[0]);
    if (!row || !acceptedPlan || !plan) return "Read AGENTS.md. Resume planning from user requirements.";
    const report = work?.findings;
    const verdicts: Verdict[] = Array.isArray(report) ? report : report?.verdicts ?? [];
    const verdict = verdicts.find(result => result.id === row.id);
    const failure = verdict && assignmentEvidence(verdict.evidence);
    const findings = report && !Array.isArray(report) ? report.findings.filter(f => f.ids.includes(row.id)) : [];
    const handoff = work?.handoff && assignmentEvidence(work.handoff);
    return [
      `Read AGENTS.md, the full contract at ${plan.file} and required skills. Check Git, source and logs.`,
      id && "Prior evidence (read only): " + taskFile(id, "progress.json") + ". Pi records handoffs automatically. Never edit workflow artifacts.",
      "Addons: " + acceptedPlan.addons.join(", "),
      `Requirement #${row.id} (${row.priority.toUpperCase()}): ${row.description}`,
      ...row.scope.map(({ area }) => "Area: " + area),
      "Acceptance checks:",
      numbered(row.checks),
      failure && "Observed failure: " + failure,
      ...findings.map((f, index) => [
        `Finding ${index + 1} of ${findings.length} (affected IDs: ${f.ids.join(", ")})`,
        `Location: ${f.file}:${f.line} (revision: ${f.revision})`,
        "Guideline: " + f.guideline,
        "Defect: " + f.defect,
        "Scenario: " + f.scenario,
        "Proposed fix: " + f.fix,
      ].join("\n")),
      handoff && "Previous handoff: " + handoff,
      HANDOFF_FORMAT,
    ].filter(Boolean).join("\n");
  };

  function assign(entries: SessionBoundaryDraft[]) {
    dispatch = false;
    clearSkillInvocation();
    persist();
    return { entries: [...entries,
      { type: "compaction" as const, firstKeptEntryId: null, summary: "Implement the assigned outcome." },
      { type: "custom_message" as const, customType: "task-resume", content: resumeText(), display: true },
    ], continue: true };
  }

  pi.on("turn_end", (event, ctx) => {
    if (blocked || planningActive || !inTask() || task.status === "complete" || !plan || !work?.pending.length) return;
    const committed = feature.finish();
    if (committed && !dispatch) {
      work.committed = true;
      persist();
    }
    if (ctx.signal?.aborted || event.outcome !== "completed" ||
        event.entries.some(entry => entry.type === "compaction")) return;
    if (dispatch) {
      const saved = readPlan(plan.file);
      if (acceptedPlan && saved && contractDigest(saved) === plan.digest) return assign(event.entries);
      return;
    }
    if (event.message?.role !== "assistant") return;
    const text = event.message.content.map(part => part.type === "text" ? part.text : "").join("\n").trim();
    if (event.toolResults.length && !committed) return;
    if (/^Blocked\s*:/i.test(text)) return;
    const handoff = /^Handoff\s*:\s*(.+)$/is.exec(text)?.[1];
    const length = handoff ? [...handoff].length : 0;
    if (!handoff || length > HANDOFF_MAX_LENGTH) {
      const reason = handoff ? `Shorten your handoff from ${length} to ${HANDOFF_MAX_LENGTH} characters or fewer. `
        : committed ? "Commit recorded. " : "";
      const content = reason + HANDOFF_FORMAT;
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
        content, display: true }], continue: true };
    }
    restoreFindings();
    const current = readTask(plan.file);
    if (!current || !acceptedPlan || contractDigest(current) !== plan.digest) return;
    if (jsonDigest({ results: current.review?.results }) !== jsonDigest({ results: work.findings })) {
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
        content: "Recorded findings changed. Report the conflict and stop.", display: true }], continue: true };
    }
    const root = addonRoot(plan.addons, path.dirname(ODOO_SKILLS_DIR));
    if (git(root, ["status", "--porcelain", "--", ...plan.addons]) !== "") {
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
        content: "Uncommitted addon changes. Commit or report blocker.\n" + HANDOFF_FORMAT, display: true }], continue: true };
    }
    const label = work.committed ? "Committed" : "No commit";
    current.changes.push({ id: work.pending[0], handoff: label + ": " + handoff });
    if (id) saveContract(taskFile(id, "progress.json"), current.changes);
    else saveContract(plan.file, current);
    lastPlanRevision = fileRevision(plan.file);
    work.pending.shift();
    work.committed = false;
    work.handoff = handoff;
    return work.pending.length ? assign(event.entries) : startReview(event.entries, plan.file);
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (blocked || !inTask() || task.status === "complete") return;
    if (ctx.isIdle()) return;
    const message = planningActive
      ? { customType: "task-resume", content: planningPrompt() }
      : reviewRequested && plan
      ? { customType: "review-gate", content: reviewRequest(plan.file, work?.related) }
      : { customType: "task-resume", content: resumeText() };
    pi.sendMessage({ ...message, display: true }, { deliverAs: "steer" });
  });
}
