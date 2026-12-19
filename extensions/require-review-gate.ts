/** Require a fresh odoo-review verdict for every business requirement. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEditTool, type EditToolInput, type ExtensionAPI, type ExtensionContext, type WriteToolInput } from "@earendil-works/pi-coding-agent";
import { REVIEW_CONTEXT, type ReviewRequest, addonDirectory, addonRoot, canonical, changedSince, repoRoot } from "./odoo_tools/scope.ts";
import { trackTask } from "./odoo_tools/task-scope.ts";

const MAX_IDLE_RUNS = 3;
import { RESUME, featureBoundary } from "./odoo_tools/compaction.ts";

const STATE_ENTRY = "review-gate-state";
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
  checks: string[];
}

interface Review {
  results: { id: string; passes: boolean; evidence: string }[];

}

interface Task {
  task: string;
  addons: string[];
  base: { branch: string; commit: string };
  outOfScope: string[];
  scope: { area: string; guidelines: string[] }[];
  requirements: Requirement[];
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

function contractDigest(task: Task) {
  // Scheduling and progress notes belong to the agent, outside the review criteria.
  const { task: title, addons, base, scope, requirements, outOfScope } = task;
  return jsonDigest({ task: title, addons, base, scope, requirements, outOfScope });
}

// A reference to a dependency in prose does not authorize another target.
function checkScope(task: Task, previous?: Task): void {
  for (const { area } of task.scope) {
    if (previous?.scope.some(row => row.area === area)) continue;
    if (/(?:^|[\s/])\.\.(?:\/|$)/.test(area)) throw new Error("Keep scope paths inside the task addon.");
    for (const match of area.matchAll(/\baddons\/([a-z_][a-z0-9_]*)/g)) {
      if (!task.addons.some(dir => path.basename(dir) === match[1])) {
        throw new Error(`Keep the contract scoped to ${task.addons.join(", ")}. Use repository-relative paths for multiple addons.`);
      }
    }
  }
}

function checkPlanUpdate(previous: Task, next: Task): void {
  for (const field of ["task", "base", "addons", "outOfScope"] as const) {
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
  const guidelines = new Set(next.scope.flatMap(row => row.guidelines));
  if (previous.scope.some(row => row.guidelines.some(ref => !guidelines.has(ref)))) {
    throw new Error("Keep existing contract guideline references when updating scope.");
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

function isMet(result: Review["results"][number] | undefined): boolean {
  return result?.passes === true && result.evidence.trim().length > 0;
}

// ------------------------------------------------------------ the review

function reviewRequest(requirementsFile: string): string {
  return `Before finishing, review your own work first. Open ${REVIEW_SKILL_MD} now with the read tool and follow it fully.
Review the full diff from the contract base and commit verified fixes. Run odoo_verify with all contract addons in order, the shared database and applicable browser tests.
Confirm fresh installation, populated upgrade, baseline records, suite and applicable HOOT and browser results. Reuse valid results for unchanged work. Report skipped checks and cite logs.
In ${requirementsFile}, update only review.results using ${REQUIREMENTS_SCHEMA}. Record each ID's passes verdict and concrete evidence, including findings and unresolved blockers. Every MUST and SHOULD must pass.`;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}...` : text);

function list(items: string[], cap = 25): string {
  return items.slice(0, cap).join("; ") + (items.length > cap ? `; ... (+${items.length - cap} more)` : "");
}

function checkReview(file: string, revisionAtRead: string | undefined, staleReviews: string[]): {
  problems: string[]; task?: Task; review?: Review;
} {
  const problems: string[] = [];
  if (!revisionAtRead) {
    problems.push(`Open ${REVIEW_SKILL_MD} with the read tool and follow it before submitting the review.`);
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

  const notMet = task.requirements.filter(({ id }) => !isMet(results.get(id)));
  const label = (row: Requirement) => `#${row.id} ${row.priority.toUpperCase()} ${clip(row.description, 140)}`;
  const unmetMust = notMet.filter(({ priority }) => priority === "must");
  if (unmetMust.length) {
    problems.push(`Every MUST must pass with evidence. Re-run the checks for: ${list(unmetMust.map(label))}.`);
  }
  const unmetShould = notMet.filter(({ priority }) => priority === "should");
  if (unmetShould.length) {
    problems.push(`Every requirement must pass with evidence. Recheck: ${list(unmetShould.map(label))}.`);
  }
  return { problems, task, review };
}

// ------------------------------------------------------- task state

const numbered = (items: string[]) => items.map((p, i) => `${i + 1}. ${p}`).join("\n");

const nextSteps = (steps: string[]) =>
  `Next steps, highest priority first:\n${numbered(steps)}`;

const MISSING_REQUIREMENTS =
  `The review gate cannot run: no task requirements file exists (${LOG_DIR}/<task>_requirements.json, ` +
  `written with the odoo-task-requirements skill). Do not review and do not keep working. ` +
  `End your final message by telling the human plainly that the task requirements file was ` +
  `missing, so the review gate did not run and the work has not been reviewed; then ` +
  `summarise what you did and what is still unverified.`;

// ------------------------------------------------------------ extension

type TaskLifecycle =
  | { status: "open" }
  | { status: "complete"; file: string; reviewDigest: string }
  | { status: "reopened"; file: string; staleReviews: string[] };

interface GateState {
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
  let outbox: { content: string; requestFile?: string } | undefined; // delivered when the agent settles
  const editedDirs = new Set<string>();
  let task: TaskLifecycle = { status: "open" };
  let reviewAtRequest: string | undefined;
  let plan: GateState["plan"];
  // The trusted body is available on reload only when the saved digest matches.
  let acceptedPlan: Task | undefined;
  let lastPlanRevision: string | undefined;
  let trackRequirementsWrites = false;
  const plannedWrites = new Map<string, { file: string; digest: string }>();
  const scriptStarts = new Map<string, string | undefined>();

  const persist = () =>
    pi.appendEntry<GateState>(STATE_ENTRY, {
      codeEdited: lastEdit > 0,
      requirementsTouched,
      editedDirs: [...editedDirs],
      task,
      plan,
    });

  const markComplete = (file: string, review: Review) => {
    task = { status: "complete", file, reviewDigest: jsonDigest(review) };
    persist();
  };

  const feature = featureBoundary();
  const resetReview = () => {
    feature.reset();
    reviewRequested = false;
    revisionAtRead = undefined;
    reviewAtRequest = undefined;
    missingReported = false;
    editSnapshot = -1;
    problemRetries.clear();
    stalledReported = false;
    outbox = undefined;
  };

  const clearSkillInvocation = () => {
    trackRequirementsWrites = false;
    plannedWrites.clear();
    scriptStarts.clear();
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
    plan = { file, digest: contractDigest(current), base: current.base.commit, addons: current.addons };
    acceptedPlan = current;
    lastPlanRevision = fileRevision(file);
    if (task.status === "reopened") task = { ...task, file };
    clearSkillInvocation();
  };

  // Only a successful script that saved this file during the injected turn
  // may use the same one-time revision permission as edit/write.
  const syncPlan = (authorized = false) => {
    if (!plan || reviewRequested || task.status === "complete") return;
    const revision = fileRevision(plan.file);
    if (revision === lastPlanRevision) return;
    const current = readTask(plan.file);
    if (!current || current.review !== null) return;
    if (!authorized && acceptedPlan && contractDigest(current) === plan.digest) {
      lastPlanRevision = revision;
      return;
    }
    try {
      checkPlanWrite(plan.file, current, authorized);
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
    const restored = plan && readPlan(plan.file);
    acceptedPlan = restored && contractDigest(restored) === plan?.digest ? restored : undefined;
    lastPlanRevision = plan && fileRevision(plan.file);
  };

  const { active: inTask } = trackTask(pi, {
    reset: restore,
    user(active) {
      clearSkillInvocation();
      resetReview();
      if (!active) return;
      if (task.status === "complete") {
        task = { status: "reopened", file: task.file, staleReviews: [task.reviewDigest] };
        persist();
      }
      trackRequirementsWrites = true;
    },
  });

  const noteSkillRead = (abs: string) => {
    if (reviewRequested && !revisionAtRead && abs === REVIEW_SKILL_MD && existsSync(abs)) {
      const file = currentFile();
      if (file) revisionAtRead = fileRevision(file);
    }
  };

  pi.on("tool_call", async (event, ctx) => {
    if (!inTask()) return;
    if (event.toolName === "bash" && plan && task.status !== "complete") feature.begin(plan.addons[0]);
    if (event.toolName === "bash" && plan && trackRequirementsWrites) {
      scriptStarts.set(event.toolCallId, fileRevision(plan.file));
    }
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const raw = inputPath(event.input as Record<string, unknown>);
    if (!raw) return;
    const file = expand(raw, ctx.cwd);
    if (!isRequirementsFile(file)) {
      const targets = plan?.addons ?? acceptedPlan?.addons;
      if (targets) {
        const resolved = canonical(file);
        const owner = addonDirectory(resolved);
        if (!owner && isScratchFile(file, resolved)) return;
        if ((owner && !targets.includes(owner)) || !targets.some(dir => resolved.startsWith(dir + path.sep))) {
          return { block: true, reason: `Edit only ${targets.join(", ")} or scratch files under /tmp. Other paths are read-only references.` };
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
      if (plan?.file === file && plan.digest === digest && reviewRequested) return;
      if (reviewRequested) return { block: true, reason: "The contract is frozen for review. In the requirements file, update only the review field." };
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

  pi.on("tool_result", async (event, ctx) => {
    if (!inTask()) return;
    if (event.toolName === "bash") {
      const started = scriptStarts.get(event.toolCallId);
      const tracked = scriptStarts.delete(event.toolCallId);
      if (!plan || reviewRequested) return;
      const revision = fileRevision(plan.file);
      if (event.isError) {
        // A later read-only command must not adopt a partially written plan.
        lastPlanRevision = revision;
        return;
      }
      const problem = syncPlan(tracked && started !== revision);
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
      return { addons, base, roots: reposEdited(cwd) };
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
      problems.unshift("Restore the original contract. In the requirements file, update only the review field.");
    }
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

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!inTask() || task.status === "complete") return undefined;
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

    const roots = reposEdited(ctx.cwd);
    if (!reviewRequested) syncPlan();
    const isRequest = !reviewRequested;
    let problems: string[];
    if (isRequest) {
      problems = [reviewRequest(requirementsFile)];
    } else {
      const checked = reviewFollowUp(roots, requirementsFile);
      problems = checked.problems;
      if (!problems.length && checked.review) {
        markComplete(requirementsFile, checked.review);
        return undefined;
      }
    }

    const problemKey = JSON.stringify([...problems].sort());
    if (editSnapshot !== lastEdit) problemRetries.clear();
    editSnapshot = lastEdit;
    const idleRuns = (problemRetries.get(problemKey) ?? -1) + 1;
    problemRetries.set(problemKey, idleRuns);
    if (idleRuns >= MAX_IDLE_RUNS) {
      stalledReported = true;
      const content = `Review gate stalled: the review did not pass and the task is not complete.\n\n` +
        `The same problems have recurred ${idleRuns} times without successful code edits. ` +
        `Rewriting review metadata or repeating failed tool calls does not count as progress.\n\n` +
        `Unresolved:\n${numbered(problems)}\n\n` +
        `Stop automatic retries. Report the unresolved review and unverified work in your final response; ` +
        `do not claim completion or change requirements to bypass the gate. Inject odoo-task-requirements again to resume review.`;
      ctx.ui?.notify?.(
        `require-review-gate: review stalled; task remains open. ${problems.join(" | ").slice(0, 400)}`,
        "warning",
      );
      return {
        entries: [...event.entries, { type: "custom_message", customType: "review-gate", content, display: true }],
        continue: true,
      };
    }
    const content = isRequest ? problems[0] : nextSteps(problems);
    outbox = { content, requestFile: isRequest ? requirementsFile : undefined };
    return undefined;
  });

  pi.on("agent_settled", event => {
    clearSkillInvocation();
    const msg = outbox;
    outbox = undefined;
    if (!inTask() || !msg || event.aborted) return;
    if (msg.requestFile) {
      reviewRequested = true;
      if (task.status === "reopened") {
        const review = readTask(msg.requestFile)?.review;
        if (review) reviewAtRequest = jsonDigest(review);
      }
    }
    pi.sendMessage(
      { customType: "review-gate", content: msg.content, display: true },
      { triggerTurn: true },
    );
  });

  const resumeText = () => {
    const file = currentFile();
    return "The context was compacted. " + RESUME +
      "\nUse read to reopen AGENTS.md, odoo-task-requirements/SKILL.md" +
      (file ? " and " + file : "") + ". Finish any truncated reads." +
      " Check Git status, the latest commit and verification logs. Finish and commit outstanding verified task changes before moving to the first unfinished requirement." +
      " If all requirements are implemented and committed, end the turn immediately.";
  };

  pi.on("turn_end", (event, ctx) => {
    if (!inTask() || task.status === "complete" || !feature.finish(plan?.addons[0])) return;
    if (ctx.signal?.aborted || event.outcome !== "completed" || !event.toolResults.length ||
        event.entries.some(entry => entry.type === "compaction")) return;
    // Pi's null cut discards all preceding entries, including older summaries.
    return { entries: [...event.entries, {
      type: "compaction" as const, firstKeptEntryId: null,
      summary: "Changes committed. Load only what the next step needs.",
    }, {
      type: "custom_message" as const, customType: "task-resume", content: resumeText(), display: true,
    }] };
  });

  pi.on("session_before_compact", event => {
    if (inTask() && task.status !== "complete" && event.reason === "threshold") return { cancel: true };
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!inTask() || task.status === "complete") return;
    if (ctx.isIdle()) return;
    pi.sendMessage({ customType: "task-resume", content: resumeText(), display: true }, { deliverAs: "steer" });
  });
}
