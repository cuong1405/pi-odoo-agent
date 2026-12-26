/** Require a fresh odoo-review verdict for every business requirement. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEditTool, type EditToolInput, type SessionBoundaryDraft, type ExtensionAPI, type ExtensionContext, type WriteToolInput } from "@earendil-works/pi-coding-agent";
import { REVIEW_CONTEXT, type ReviewRequest, addonDirectory, addonRoot, canonical, changedSince, git, repoRoot, verificationScope } from "./odoo_tools/scope.ts";
import { STATE_ENTRY, trackTask } from "./odoo_tools/task-scope.ts";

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

const PLANNING_RULE = `Planning only. Inspect read-only. `
  + `Write or edit only ${LOG_DIR}/<task>_requirements.json.`;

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
  proof?: "pinned-upgrade" | "focused-test";
  priority: "must" | "should";
  description: string;
  source: string;
  scope: { area: string; guidelines: string[] }[];
  checks: string[];
}

interface Review {
  results: { id: string; passes: boolean; evidence: string }[];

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
  if (schema.type && ![schema.type].flat().includes(kind)) {
    fail(`must be ${[schema.type].flat().join(" or ")}`);
  }
  if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.join(", ")}`);
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) {
    fail(schema.description ?? `must match pattern ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) fail(`must have at least ${schema.minItems} entries`);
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

function validateTask(data: unknown): Task {
  if (!requirementsSchema) {
    try {
      requirementsSchema = JSON.parse(readFileSync(REQUIREMENTS_SCHEMA, "utf8")) as JsonSchema;
    } catch (error) {
      throw new Error(`Cannot load the installed schema at ${REQUIREMENTS_SCHEMA}: ${errorMessage(error)}`);
    }
  }

  validate(data, requirementsSchema, requirementsSchema);
  const task = data as Task;
  addonRoot(task.addons, path.dirname(ODOO_SKILLS_DIR));
  const ids = new Set<string>();
  for (const requirement of task.requirements) {
    if (ids.has(requirement.id)) throw new Error(`Duplicate requirement ID: ${requirement.id}`);
    ids.add(requirement.id);
  }
  return task;
}

function parseTask(file: string): Task {
  return validateTask(JSON.parse(readFileSync(file, "utf8")));
}

function readPlan(file: string) {
  // A broken review must remain repairable without unlocking the planning fields.
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return validateTask({ ...data, review: null });
  } catch {
    return undefined;
  }
}

function readTask(file: string): Task | undefined {
  try {
    return parseTask(file);
  } catch {
    return undefined;
  }
}

function fileRevision(file: string) {
  // Detect both in-place saves and atomic replacements, even for identical JSON.
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function saveContract(file: string, data: Task) {
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

function contractDigest(task: Task, includeScope = true) {
  // Handoffs and verdicts are evidence, never acceptance criteria.
  const { task: title, addons, base, requirements } = task;
  const rows = includeScope ? requirements : requirements.map(({ scope, ...business }) => business);
  return jsonDigest({ task: title, addons, base, requirements: rows });
}

// A reference to a dependency in prose does not authorize another target.
function checkScope(task: Task, previous?: Task): void {
  const known = new Set(previous?.requirements.flatMap(row => row.scope.map(item => item.area)));
  for (const { area } of task.requirements.flatMap(row => row.scope)) {
    if (known.has(area)) continue;
    if (/(?:^|[\s/])\.\.(?:\/|$)/.test(area)) throw new Error("Keep scope paths inside the task addon.");
    for (const match of area.matchAll(/\baddons\/([a-z_][a-z0-9_]*)/g)) {
      if (!task.addons.some(dir => path.basename(dir) === match[1])) {
        throw new Error(`Keep the contract scoped to ${task.addons.join(", ")}. Use repository-relative paths for multiple addons.`);
      }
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
        row.source !== original.source || row.proof !== original.proof || original.checks.some(check => !row.checks.includes(check))) {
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
  return new Map(review.results.map((result) => [result.id, result]));
}

// ------------------------------------------------------------ the review

function reviewRequest(requirementsFile: string): string {
  return `Read AGENTS.md and ${REVIEW_SKILL_MD}. Follow both to review every addon in ${requirementsFile}.
Enforce business scope. Challenge technical assumptions.
Run odoo_verify. Retest every check end to end. For pinned-upgrade, rerun prepare, upgrade, check with assertions.
Record all findings in review.results in ${requirementsFile}. One verdict per ID. Failures need scenario, expected, actual. Never fix code. Stop.
Default to passes: false. Set passes: true only with evidence of the required business outcome. Any gap fails the ID.`;
}

function list(items: string[], cap = 25): string {
  return items.slice(0, cap).join("; ") + (items.length > cap ? `; ... (+${items.length - cap} more)` : "");
}

function checkReview(file: string, revisionAtRead: string | undefined, staleReviews: string[]): {
  problems: string[]; task?: Task; review?: Review;
} {
  const problems: string[] = [];
  if (!revisionAtRead) {
    problems.push(`Open ${REVIEW_SKILL_MD} with the read tool. Follow it.`);
  }
  let task: Task;
  try {
    task = parseTask(file);
  } catch (error) {
    problems.push(`Repair ${file} using the requirements schema. ${errorMessage(error)}`);
    return { problems };
  }
  const { review } = task;
  if (!revisionAtRead || !review || fileRevision(file) === revisionAtRead || staleReviews.includes(jsonDigest(review))) {
    problems.push("Resume the requested odoo-review. Save fresh review.results for each requirement.");
    return { problems, task };
  }

  const ids = new Set(task.requirements.map(({ id }) => id));
  const results = resultIndex(review);
  const missing = task.requirements.filter(({ id }) => !results.has(id)).map(({ id }) => id);
  const unknown = [...results.keys()].filter((id) => !ids.has(id));
  if (results.size !== review.results.length) problems.push("review.results has duplicate requirement IDs.");
  if (unknown.length) problems.push(`review.results has unknown IDs: ${list(unknown)}.`);
  if (missing.length) problems.push(`review.results is missing requirement IDs: ${list(missing)}.`);

  return { problems, task, review };
}

// ------------------------------------------------------- task state

const numbered = (items: string[]) => items.map((p, i) => `${i + 1}. ${p}`).join("\n");

const nextSteps = (steps: string[]) =>
  `Next steps, highest priority first:\n${numbered(steps)}`;

const HANDOFF_MAX_LENGTH = 1000;
const HANDOFF_FORMAT =
  "Use tools until verified or blocked. Final answer only: choose one status.\n" +
  `Handoff: <outcome + evidence, max ${HANDOFF_MAX_LENGTH} characters>\n` +
  "Blocked: <unresolved check and cause>";

const MISSING_REQUIREMENTS =
  `Missing task contract (${LOG_DIR}/<task>_requirements.json). Stop work. ` +
  `Report changes and gaps.`;

// ------------------------------------------------------------ extension

type TaskLifecycle =
  | { status: "open" }
  | { status: "complete"; file: string; reviewDigest: string }
  | { status: "reopened"; file: string; staleReviews: string[] };

// A printed readiness marker cannot establish a populated upgrade fixture.
function hasFixtureCode(code = "") {
  return code.split("\n").some(line => {
    const statement = line.trim();
    return statement && !/^(?:#|pass\b|env\s*=\s*env\b|print\s*\(|assert\b)/.test(statement);
  });
}

interface Work {
  pending: string[];
  handoff?: string;
  committed?: boolean;
  failures: number;
  findings?: Review["results"];
}

interface GateState {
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
  let revisionAtRead: string | undefined;
  let missingReported = false;
  let editSnapshot = -1; // last successful code edit at the previous gate run
  const problemRetries = new Map<string, number>();
  let stalledReported = false;
  let challengedRuntime = false;
  let blockerRetries = 0;
  let failedTool = false;
  // Accept only live tool results. Never derive proof from Gemini's text or a log path.
  let proof: { prepared?: boolean; upgraded?: string; checked?: string; tested?: string; verified?: string } = {};
  let proofRetries = 0;
  const clearProof = () => {
    proof = {};
    proofRetries = blockerRetries = 0;
    failedTool = false;
    challengedRuntime = false;
  };
  const evidenceRule = (row: Requirement) => {
    if (row.proof === "pinned-upgrade") return "Pi requires odoo_migration prepare → upgrade → check. Separate calls. Use assert and print in check. Pin only. Verify fresh install during review.";
    if (row.proof === "focused-test") return "Pi requires successful odoo_test on current code. Cite selector and result.";
    return "";
  };
  const editedDirs = new Set<string>();
  let task: TaskLifecycle = { status: "open" };
  let reviewAtRequest: string | undefined;
  let work: Work | undefined;
  let dispatch = false;
  let plan: GateState["plan"];
  // The trusted body is available on reload only when the saved digest matches.
  let acceptedPlan: Task | undefined;
  let lastPlanRevision: string | undefined;
  let trackRequirementsWrites = false;
  const plannedWrites = new Map<string, { file: string; digest: string }>();

  const persist = () =>
    pi.appendEntry<GateState>(STATE_ENTRY, {
      planning: trackRequirementsWrites,
      dispatch,
      codeEdited: lastEdit > 0,
      requirementsTouched,
      editedDirs: [...editedDirs],
      task,
      plan,
      work: structuredClone(work),
    });

  const markComplete = (file: string, review: Review) => {
    task = { status: "complete", file, reviewDigest: jsonDigest(review) };
    persist();
  };

  const feature = featureBoundary();
  const resetReview = () => {
    feature.reset();
    clearProof();
    reviewRequested = false;
    revisionAtRead = undefined;
    reviewAtRequest = undefined;
    missingReported = false;
    editSnapshot = -1;
    problemRetries.clear();
    stalledReported = false;
  };

  const clearSkillInvocation = () => {
    trackRequirementsWrites = false;
    plannedWrites.clear();
  };

  const checkPlanWrite = (file: string, next: Task, authorized: boolean) => {
    if (next.review !== null) throw new Error("Set review to null when writing a new or revised contract.");
    const sameFile = plan?.file === file;
    const previous = sameFile ? acceptedPlan : undefined;
    if (authorized) {
      const target = sameFile ? plan?.addons ?? previous?.addons : undefined;
      if (target && JSON.stringify(next.addons) !== JSON.stringify(target)) {
        throw new Error(`This task targets ${target.join(", ")}. Keep the addons and their order unchanged.`);
      }
      checkScope(next, previous);
    } else if (previous) {
      checkPlanUpdate(previous, next);
    } else if (contractDigest(next) !== plan?.digest) {
      throw new Error("Restore the original contract before updating the plan.");
    }
  };

  const pinPlan = (file: string, current: Task) => {
    // A new guideline map or technical note does not reopen completed outcomes.
    if (!work || !acceptedPlan || plan?.file !== file ||
        contractDigest(current, false) !== contractDigest(acceptedPlan, false)) {
      work = { pending: current.requirements.map(row => row.id), failures: 0 };
      dispatch = true;
      resetReview();
    }
    if (trackRequirementsWrites && work.pending.length) dispatch = true;
    requirementsTouched = true;
    plan = { file, digest: contractDigest(current), base: current.base.commit, addons: current.addons };
    acceptedPlan = current;
    lastPlanRevision = fileRevision(file);
    if (task.status === "reopened") task = { ...task, file };
    clearSkillInvocation();
  };

  // A shell command can bypass edit/write previews. Recover from the gate's
  // saved findings, never from the version the command just wrote.
  const restoreFindings = () => {
    if (reviewRequested || !plan || !work?.pending.length) return;
    const revision = fileRevision(plan.file);
    if (!revision) return;
    let current: Task;
    try {
      current = JSON.parse(readFileSync(plan.file, "utf8"));
    } catch {
      return; // A malformed contract still fails the handoff checks.
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) return;
    if (trackRequirementsWrites && current.review === null && contractDigest(current) !== plan.digest) return;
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
    if (trackRequirementsWrites) return;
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
    seq = lastEdit = 0;
    requirementsTouched = false;
    editedDirs.clear();
    resetReview();
    clearSkillInvocation();
    let saved: GateState | undefined;
    try {
      const entry = ctx.sessionManager
        .getBranch()
        .filter((e) => e.type === "custom" && e.customType === STATE_ENTRY)
        .at(-1);
      if (entry?.type === "custom") saved = entry.data as GateState | undefined;
    } catch {
      // a session without a readable branch simply starts with no remembered work
    }
    if (saved?.codeEdited) lastEdit = ++seq;
    requirementsTouched = saved?.requirementsTouched === true;
    for (const dir of saved?.editedDirs ?? []) editedDirs.add(dir);

    task = saved?.task ?? { status: "open" };
    plan = saved?.plan;
    work = structuredClone(saved?.work);
    trackRequirementsWrites = saved?.planning === true;
    dispatch = saved?.dispatch === true;
    const restored = plan && readPlan(plan.file);
    acceptedPlan = restored && contractDigest(restored) === plan?.digest ? restored : undefined;
    lastPlanRevision = plan && fileRevision(plan.file);
  };

  const { active: inTask } = trackTask(pi, {
    reset: restore,
    user(planning) {
      if (trackRequirementsWrites) return;
      if (work && (planning || stalledReported)) work.failures = 0;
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
      trackRequirementsWrites = true;
      dispatch = false;
      persist();
    },
  });

  // A human at the Pi prompt supplies the file fingerprint. Tool writes cannot
  // authorize contract replacement. The previous contract proves the old pin.
  pi.registerCommand("resume-contract", {
    description: "Adopt a host-revised contract and resume changed IDs. Supply its SHA-256 prefix.",
    handler: async (args, ctx) => {
      if (!ctx.isIdle() || !plan || !work?.pending.length || task.status !== "open" ||
          reviewRequested || trackRequirementsWrites || work.findings) {
        throw new Error("Requires an idle, open implementation task.");
      }
      const raw = readFileSync(plan.file, "utf8");
      const fingerprint = createHash("sha256").update(raw).digest("hex").slice(0, 16);
      if (args.trim() !== fingerprint) throw new Error("Contract fingerprint mismatch.");
      const previous = parseTask(plan.file + ".previous");
      const next = validateTask(JSON.parse(raw));
      const ids = (value: Task) => value.requirements.map(row => row.id);
      if (contractDigest(previous) !== plan.digest || next.review !== null || previous.review !== null ||
          next.task !== previous.task || jsonDigest(next.base) !== jsonDigest(previous.base) ||
          jsonDigest(next.addons) !== jsonDigest(previous.addons) || jsonDigest(ids(next)) !== jsonDigest(ids(previous)) ||
          jsonDigest(next.changes.slice(0, previous.changes.length)) !== jsonDigest(previous.changes)) {
        throw new Error("Keep the task, pinned base, addons, IDs and handoff history intact.");
      }
      checkScope(next, previous);
      const pending = work.pending;
      const reopened = next.requirements.filter((row, i) =>
        pending.includes(row.id) || jsonDigest(row) !== jsonDigest(previous.requirements[i]));
      if (contractDigest(next) === plan.digest) throw new Error("Contract already current.");
      pinPlan(plan.file, next);
      work = { pending: reopened.map(row => row.id), failures: 0 };
      dispatch = false;
      persist();
      pi.sendMessage({ customType: "task-resume", content: "Revised contract. Discard prior assignments.\n" + resumeText(), display: true }, { triggerTurn: true });
    },
  });

  const canVerify = () => inTask() && reviewRequested && task.status !== "complete";

  // Pi can compact and continue within one run. Project each request separately
  // so the next assignment and the final reviewer get the right declarations.
  pi.on("context_with_system", ({ messages }) => {
    if (canVerify()) return;
    return { messages: messages.map(message => {
      if (message.role !== "system") return message;
      const sections = { ...message.sections };
      for (const key of ["tools", "rules"]) {
        if (sections[key]) sections[key] = sections[key].split("\n").filter(line => !line.includes("odoo_verify")).join("\n");
      }
      return {
        ...message, sections,
        toolsAdded: message.toolsAdded?.filter(tool => tool.name !== "odoo_verify"),
        toolsRemoved: message.toolsRemoved?.filter(tool => tool.name !== "odoo_verify"),
      };
    }) };
  });

  const noteSkillRead = (abs: string) => {
    if (reviewRequested && !revisionAtRead && abs === REVIEW_SKILL_MD && existsSync(abs)) {
      const file = currentFile();
      if (file) revisionAtRead = fileRevision(file);
    }
  };

  pi.on("tool_call", async (event, ctx) => {
    const raw = inputPath(event.input as Record<string, unknown>);
    if (trackRequirementsWrites || dispatch) {
      if (["read", "ls", "grep", "find", "bash"].includes(event.toolName)) return;
      if (event.toolName.startsWith("odoo_") && event.toolName !== "odoo_verify") return;
      if (!inTask() || !raw || (event.toolName !== "write" && event.toolName !== "edit")) {
        return { block: true, reason: PLANNING_RULE };
      }
      const file = expand(raw, ctx.cwd);
      const existing = lstatSync(file, { throwIfNoEntry: false });
      if (!isRequirementsFile(file) || path.dirname(file) !== LOG_DIR ||
          (existing && (!existing.isFile() || existing.nlink !== 1))) {
        return { block: true, reason: PLANNING_RULE };
      }
      if (plan && file !== plan.file) return { block: true, reason: `Revise only the current contract at ${plan.file}.` };
    }
    if (event.toolName === "odoo_verify" && !canVerify()) {
      return { block: true, reason: "Managed review only. Use odoo_test now." };
    }
    if (!inTask()) return;
    if (event.toolName === "odoo_migration" && !dispatch && !trackRequirementsWrites) {
      const input = event.input as { action?: string; code?: string };
      const pinned = acceptedPlan?.requirements.some(row => row.proof === "pinned-upgrade" &&
        (reviewRequested || row.id === work?.pending[0]));
      if (pinned && input.action === "prepare" && !hasFixtureCode(input.code)) {
        return { block: true, reason: "Empty fixture. Seed real records with ORM. Print IDs and expected values. Retry prepare." };
      }
    }
    if (event.toolName === "bash" && plan && work?.pending.length && !dispatch) {
      const dir = plan.addons[0];
      feature.begin(existsSync(dir) ? dir : path.dirname(dir));
    }
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    if (!raw) return;
    const file = expand(raw, ctx.cwd);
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
      const revision = trackRequirementsWrites && next.review === null && digest !== plan?.digest;
      if (!reviewRequested && work?.pending.length && !revision &&
          jsonDigest({ results: next.review?.results }) !== jsonDigest({ results: work.findings })) {
        return { block: true, reason: "Leave the contract to Pi. Keep the recorded findings intact." };
      }
      if (next.review !== null && plan?.file === file && plan.digest === digest) {
        if (reviewRequested) return;
        // Progress updates after a correction commit can carry the previous findings forward.
        const prior = readTask(file)?.review;
        if (prior && jsonDigest(prior) === jsonDigest(next.review)) {
          validateTask(next);
          return;
        }
      } else if (reviewRequested && next.review !== null) {
        return { block: true, reason: "Keep the contract intact when submitting verdicts. Set review to null before adding checks or requirements." };
      }
      if (!trackRequirementsWrites && plan?.file !== file) {
        return { block: true, reason: "Keep the original contract file. A new task requires the injected odoo-task-requirements skill." };
      }
      validateTask(next);
      checkPlanWrite(file, next, trackRequirementsWrites);
      plannedWrites.set(event.toolCallId, { file, digest });
    } catch (error) {
      return { block: true, reason: `Repair the proposed requirements JSON using ${REQUIREMENTS_SCHEMA}. ${errorMessage(error)}` };
    }
  });

  const revision = () => verificationScope(reposEdited(), plan!.base!).digest;

  pi.on("tool_result", async (event, ctx) => {
    if (!inTask()) return;
    failedTool = event.isError === true;
    if (plan?.base && acceptedPlan && !dispatch && !trackRequirementsWrites &&
        ["odoo_migration", "odoo_test", "odoo_verify"].includes(event.toolName)) {
      const input = event.input as { addons?: string[]; action?: string; code?: string };
      if (JSON.stringify(input.addons) === JSON.stringify(plan.addons)) {
        if (event.toolName === "odoo_test") proof.tested = event.isError ? undefined : revision();
        if (event.toolName === "odoo_verify" && reviewRequested) proof.verified = event.isError ? undefined : revision();
        if (event.toolName === "odoo_migration") {
          proof.checked = undefined;
          if (input.action === "prepare") {
            proof.prepared = !event.isError && hasFixtureCode(input.code);
            proof.upgraded = undefined;
          } else if (input.action === "upgrade") {
            proof.upgraded = proof.prepared && !event.isError ? revision() : undefined;
          } else if (input.action === "check" && !event.isError && proof.upgraded &&
              proof.upgraded === revision() && /^\s*assert(?:\s|\()/m.test(input.code ?? "")) {
            proof.checked = proof.upgraded;
          }
        }
      }
    }
    if (plan && fileRevision(plan.file) !== lastPlanRevision && restoreFindings()) {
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
      if (event.toolName === "read") noteSkillRead(abs);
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
      const root = repoRoot(existsSync(dir) ? dir : path.dirname(dir));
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
  // Share the last accepted scope without making a file read a tool prerequisite.
  pi.events.on(REVIEW_CONTEXT, data => {
    if (!inTask() || !plan) return;
    const { addons, base = acceptedPlan?.base.commit } = plan;
    (data as ReviewRequest).resolve = (selected, cwd) => {
      if (selected.some(dir => !addons.includes(dir))) {
        throw new Error(`This task targets ${addons.join(", ")}. Use only declared addon paths.`);
      }
      return { addons, base, roots: reposEdited(cwd), canVerify: canVerify() };
    };
  });

  const staleReviews = () => {
    if (task.status !== "reopened") return [];
    return reviewAtRequest ? [...task.staleReviews, reviewAtRequest] : task.staleReviews;
  };

  // Show the whole sequence in one turn. Only observed blockers affect completion and retries.
  const reviewFollowUp = (roots: Set<string>, requirementsFile: string) => {
    const { problems, task: current, review } = checkReview(requirementsFile, revisionAtRead, staleReviews());
    const changedContract = current && contractDigest(current) !== plan?.digest;
    if (changedContract) {
      problems.unshift("Restore the original contract. Set review to null before adding checks or requirements.");
    }
    if (!acceptedPlan) problems.push("Restore the accepted business contract.");
    if (!current || changedContract) return { problems, review };

    if (review && current.requirements.some(row => row.proof)) {
      const digest = revision();
      if (review.results.some(row => row.passes) && proof.verified !== digest)
        problems.push("Run odoo_verify on the final code before passing any ID.");
      if (current.requirements.some(row => row.proof === "pinned-upgrade" &&
          review.results.some(result => result.id === row.id && result.passes)) && proof.checked !== digest)
        problems.push("Rerun pinned odoo_migration prepare, upgrade, check. Assert outcomes before passing upgrade IDs.");
    }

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
    clearProof();
    reviewRequested = true;
    if (task.status === "reopened") {
      const prior = readTask(requirementsFile)?.review;
      if (prior) reviewAtRequest = jsonDigest(prior);
    }
    return {
      entries: [
        ...entries,
        { type: "compaction" as const, firstKeptEntryId: null, summary: "Review the task independently." },
        { type: "custom_message" as const, customType: "review-gate", content: reviewRequest(requirementsFile), display: true },
      ],
      continue: true,
    };
  }

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!inTask() || task.status === "complete") return undefined;
    if (trackRequirementsWrites) return;
    if (stalledReported) return undefined;
    if (!inFlight()) return undefined; // nothing started: questions and read-only work are never held
    if (event.outcome !== "completed") return undefined;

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
        const failures = (work?.failures ?? 0) + 1;
        if (failures > MAX_IDLE_RUNS) {
          stalledReported = true;
          return { entries: [...event.entries, { type: "custom_message" as const, customType: "review-gate",
            content: "Review gate stalled. Report failures. Stop.", display: true }], continue: true };
        }
        work = { pending, failures, findings: review.results };
        resetReview();
        persist();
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
    if (!row || !acceptedPlan) return "Read AGENTS.md. Resume planning from user requirements.";
    const finding = work?.findings?.find(result => result.id === row.id);
    const failure = finding && assignmentEvidence(finding.evidence);
    const handoff = work?.handoff && assignmentEvidence(work.handoff);
    return [
      "Read AGENTS.md and required skills. Check Git, source, logs.",
      "Implement only this business outcome.",
      "Addons: " + acceptedPlan.addons.join(", "),
      `Requirement #${row.id} (${row.priority.toUpperCase()}): ${row.description}`,
      "Use read on every listed section before edits.",
      ...row.scope.flatMap(({ area, guidelines }) => [
        "Area: " + area,
        "Guidelines: " + guidelines.join(", "),
      ]),
      "Acceptance checks:",
      numbered(row.checks),
      failure && "Observed failure: " + failure,
      handoff && "Previous handoff (verify): " + handoff,
      evidenceRule(row),
      "Run focused checks. Commit task changes. Pi updates the contract.",
      HANDOFF_FORMAT,
    ].filter(Boolean).join("\n");
  };

  function assign(entries: SessionBoundaryDraft[]) {
    clearProof();
    dispatch = false;
    clearSkillInvocation();
    persist();
    return { entries: [...entries,
      { type: "compaction" as const, firstKeptEntryId: null, summary: "Implement the assigned outcome." },
      { type: "custom_message" as const, customType: "task-resume", content: resumeText(), display: true },
    ], continue: true };
  }

  pi.on("turn_end", (event, ctx) => {
    if (trackRequirementsWrites || !inTask() || task.status === "complete" || !plan || !work?.pending.length) return;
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
    const row = acceptedPlan?.requirements.find(item => item.id === work?.pending[0]);
    if (/^Blocked\s*:/i.test(text)) {
      const protocol = /(?:assistant response|Pi JSON|plain prose|response format|turn ended)/i.test(text);
      const incomplete = row?.proof === "pinned-upgrade" ? proof.checked !== revision()
        : row?.proof === "focused-test" && proof.tested !== revision();
      if (ctx.model?.provider === "gemini-web" && !failedTool && (protocol || incomplete) &&
          !/\b(?:EACCES|ENOENT|permission denied|exit code|traceback|HTTP \d{3}|missing declaration|user decision)\b/i.test(text)) {
        if (++blockerRetries > 2) return;
        const next = row?.proof !== "pinned-upgrade" ? (row ? evidenceRule(row) : "")
          : !proof.prepared ? "Run odoo_migration prepare. Seed actual ORM fixtures. Print IDs and values."
          : proof.upgraded !== revision() ? "Run odoo_migration upgrade on the prepared snapshot."
          : proof.checked !== proof.upgraded ? "Run odoo_migration check. Assert outcomes and print observations."
          : "Check remaining acceptance criteria.";
        return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
          content: "Pi decoded your answer. Prior results stand. Never report formatting or unfinished work as a blocker. " + next +
            " Send the next safe call. Never repeat successful writes. Cite an actual failure or missing prerequisite to stop.",
          display: true }], continue: true };
      }
      // Correct confusion about the web UI once. Never retry a failed operation here.
      if (ctx.model?.provider === "gemini-web" && !challengedRuntime &&
          /(?:tool|search|call).{0,40}(?:budget|limit|quota).{0,30}(?:exhausted|reached|spent|used up)/i.test(text) &&
          !/\b(?:HTTP|429|quota_exceeded|rate_limit)\b/i.test(text)) {
        challengedRuntime = true;
        return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
          content: "Gemini search limits do not govern Pi. Send the next declared call. Cite the exact Pi error if it fails.",
          display: true }], continue: true };
      }
      if (ctx.model?.provider !== "gemini-web" || challengedRuntime ||
          !/\b(?:runtime|native tools?|image_agent|video_generation|Pi response protocol)\b/i.test(text) ||
          !/\b(?:unavailable|no |only |cannot|not available|lack|missing)\b/i.test(text) ||
          /\b(?:EACCES|ENOENT|permission denied|exit code|traceback|tool error)\b/i.test(text)) return;
      challengedRuntime = true;
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
        content: 'Pi executes JSON calls on the VPS. Ignore Gemini’s native tools. Use the latest results. Request the next declared call. If blocked, cite the failed call and error or missing declaration.',
        display: true }], continue: true };
    }
    const handoff = /^Handoff\s*:\s*(.+)$/is.exec(text)?.[1];
    const length = handoff ? [...handoff].length : 0;
    if (!handoff || /(?:^|\s)Blocked\s*:/i.test(handoff) || length > HANDOFF_MAX_LENGTH) {
      const reason = handoff ? `Shorten your handoff from ${length} to ${HANDOFF_MAX_LENGTH} characters or fewer. `
        : committed ? "Commit recorded. " : "";
      const content = reason + HANDOFF_FORMAT;
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
        content, display: true }], continue: true };
    }
    if (row?.proof && (row.proof === "pinned-upgrade" ? proof.checked : proof.tested) !== revision()) {
      const retry = ++proofRetries <= 2;
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "task-resume",
        content: "Handoff rejected. " + evidenceRule(row) + (retry ? "" : " Assignment remains pending."),
        display: true }], continue: retry };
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
    const label = work.committed ? "Committed" : "Verified";
    current.changes.push({ id: work.pending[0], handoff: label + ": " + handoff });
    saveContract(plan.file, current);
    lastPlanRevision = fileRevision(plan.file);
    work.pending.shift();
    work.committed = false;
    work.handoff = handoff;
    persist();
    return work.pending.length ? assign(event.entries) : startReview(event.entries, plan.file);
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!inTask() || task.status === "complete") return;
    if (ctx.isIdle()) return;
    const message = trackRequirementsWrites
      ? { customType: "task-resume", content: PLANNING_RULE }
      : reviewRequested && plan
      ? { customType: "review-gate", content: reviewRequest(plan.file) }
      : { customType: "task-resume", content: resumeText() };
    pi.sendMessage({ ...message, display: true }, { deliverAs: "steer" });
  });
}
