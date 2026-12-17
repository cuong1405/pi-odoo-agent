/**
 * Only a user prompt with the expanded odoo-task-requirements skill starts this gate.
 * The agent may not stop working until it has reviewed its own work with
 * the odoo-review skill against the task requirements and the review bar is met. While the
 * task is open, compaction is followed by its current state and next steps.
 *
 * Why: in a long autonomous session nobody reviews between rounds, and an agent working from
 * a bloated context gives up ("scope too large", "missing infrastructure") or says "done".
 * Prose in AGENTS.md cannot stop that, and neither can the model's own summary of a long
 * session. Two things work: holding the turn open where the agent tries to stop, and
 * rebuilding the state of the task from the FILE and git (not from memory) whenever the
 * context was compacted, so the agent resumes from the highest-priority open item.
 *
 * One file is the single source of truth: `<log dir>/<task>_requirements.json`, which the agent
 * writes with the odoo-task-requirements skill. Pin the path and planning digest when that
 * write succeeds. Before review the agent can refine assumptions and scope mappings and
 * add requirements and checks. Each accepted revision protects those additions. A new
 * skill injection permits a change to the underlying commitments. An allowed script
 * can revise the bound file under the same rules as Pi's edit and write tools.
 *
 *  0. If no requirements file exists when the agent tries to finish, the gate does not run:
 *     the agent is sent back once, only to tell the human in its final message that the file
 *     was missing and the work was not reviewed.
 *  1. Work in flight: the agent edited code, or wrote a requirements file, in this session
 *     (remembered across /reload and resume through a session entry). When it tries to
 *     finish it is sent to review its own work: load the odoo-review skill NOW (a fresh read
 *     of its SKILL.md after this request), follow ALL of that skill's instructions strictly
 *     (nothing of the skill is restated here), and record the review in the requirements file.
 *  2. Each later attempt to finish is checked against facts the extension can verify,
 *     because the agent writes the review itself and cannot be trusted to grade itself:
 *     - the review was submitted after the request, final addon checks and image inspections;
 *     - the skill was read after the request, and every guideline file named in the
 *       `guidelinesRead` array is a normalized skills-relative Markdown path successfully
 *       opened with the read tool after the request (installed or official checkout skills);
 *     - the file has a `base.commit`, and every file changed since it (committed,
 *       uncommitted, untracked, in the repos the agent edited) appears in `review.reviewedFiles`,
 *       so the review covers the whole task;
 *     - every MUST requirement has `passes: true` and non-empty evidence, and at least
 *       90% of both original and expanded requirements pass;
 *     - at least 90% of the findings are `fixed` AND name a commit hash that exists in the
 *       repo and is reachable from HEAD.
 *     Otherwise the agent goes back to work on the open items.
 *  3. A passing review completes the task across prompts, edits, compaction, reload and resume.
 *     Inject odoo-task-requirements into a user prompt to reopen it for a fresh review. The
 *     review follows the rewritten contract when the agent successfully updates requirements.
 *     An existing version-1 review can complete a task on upgrade if its recorded evidence
 *     passes the checks that can be verified without the original review run.
 *
 * Every message that sends the agent back has two parts, both computed from the file and git:
 *  - Task state: requirements (MUST/SHOULD counts), the review if it was written (met count,
 *    each unmet MUST with its text and Check, open findings), and per repo the commits since
 *    `base.commit` and the uncommitted files.
 *  - Next steps: review corrections, final addon runs, any returned screenshots, then
 *    the evidence save. Conditional instructions do not count as unresolved problems.
 *
 * Use one compaction budget at completed tool boundaries and before queued
 * continuations. A successful checkpoint requires fresh reads before edits.
 * Never interrupt a running agent with manual compaction.
 * Never queue an idle reminder that could leak into an unrelated user prompt.
 *
 * A review with no findings has an empty `review.findings` array.
 *
 * The gate stops automatic retries when the same blockers recur three times
 * without successful code edits, including when the agent cycles through
 * different sets of blockers.
 * Metadata-only rewrites and failed edits do not count as progress. A new skill invocation
 * starts review again. Work and lifecycle state are stored with `pi.appendEntry` and
 * restored on `session_start` and `session_tree`.
 *
 * Install: copy this file, odoo-tools.ts and odoo_tools/ to /home/ubuntu/.pi/agent/extensions/ and run /reload.
 * Env: ODOO_LOG_DIR overrides the log directory (default /home/ubuntu/src/odoo/log);
 *      PI_SKILLS_DIR overrides the skills directory (default /home/ubuntu/.pi/agent/skills).
 *      ODOO_SKILLS_DIR overrides official checkout skills (default /home/ubuntu/src/odoo/odoo/skills).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEditTool, type EditToolInput, type ExtensionAPI, type ExtensionContext, type WriteToolInput } from "@earendil-works/pi-coding-agent";
import { REVIEW_CONTEXT, type ReviewRequest, addonDirectory, addonRoot, canonical, changedSince, git, repoRoot, verificationScope } from "./odoo_tools/scope.ts";
import { trackTask } from "./odoo_tools/task-scope.ts";

const MIN_FIXED_RATIO = 0.9;
const MIN_MET_RATIO = 0.9;
const MAX_IDLE_RUNS = 3;
import { CHECKPOINT, RESUME, nativeCheckpoint, shouldCheckpoint, turnCheckpoint } from "./odoo_tools/compaction.ts";

const STATE_ENTRY = "review-gate-state";
const LOG_DIR = path.resolve(
  process.env.ODOO_LOG_DIR || path.join(os.homedir(), "src", "odoo", "log"),
);
const SKILLS_DIR = path.resolve(
  process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi", "agent", "skills"),
);
const REVIEW_SKILL_MD = path.join(SKILLS_DIR, "odoo-review", "SKILL.md");
const ODOO_SKILLS_DIR = path.resolve(
  process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src", "odoo", "odoo", "skills"),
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

interface Finding {
  id: string;
  file: string;
  location: string;
  status: "open" | "fixed" | "flagged";
  fixCommit: string | null;
}

interface Review {
  results: { id: string; passes: boolean; evidence: string }[];
  reviewedFiles: string[];
  guidelinesRead: string[];
  findings: Finding[];
}

interface Task {
  schemaVersion: number;
  task: string;
  addons: string[];
  base: { branch: string; commit: string };
  acceptance: string[];
  outOfScope: string[];
  scope: { area: string; guidelines: string[]; examples?: string[] }[];
  assumptions: string[];
  planningReads: string[];
  changes: string[];
  requirements: Requirement[];
  review: Review | null;
}

interface JsonSchema {
  $defs?: Record<string, JsonSchema>;
  $ref?: string;
  type?: string | string[];
  const?: unknown;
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
  if ("const" in schema && value !== schema.const) fail(`must equal ${schema.const}`);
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

function parseTask(file: string): { task: Task; mtime: number } {
  return { task: validateTask(JSON.parse(readFileSync(file, "utf8"))), mtime: statSync(file).mtimeMs };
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
    return parseTask(file).task;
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
  const { review, ...contract } = task;
  return jsonDigest(contract);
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
  for (const field of ["schemaVersion", "task", "base", "addons", "acceptance", "outOfScope"] as const) {
    if (jsonDigest({ value: previous[field] }) !== jsonDigest({ value: next[field] })) {
      throw new Error(`Keep contract field ${field} unchanged. Record discoveries in assumptions.`);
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
  if (previous.planningReads.some(file => !next.planningReads.includes(file))) {
    throw new Error("Keep existing contract planningReads. Add newly read files.");
  }
  if (previous.changes.some((change, i) => next.changes[i] !== change)) {
    throw new Error("Only append to contract changes.");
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

function isStaleReview(review: Review, mtime: number, since: number, digests: string[]): boolean {
  return mtime < since || (digests.length > 0 && digests.includes(jsonDigest(review)));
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

function newestRequirementsFile(): string | undefined {
  try {
    const files = readdirSync(LOG_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(REQUIREMENTS_SUFFIX))
      .map((entry) => path.join(LOG_DIR, entry.name));
    files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return files[0];
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ git

/** A `fixed` finding must name a real commit that is reachable from HEAD. */
function hasRealCommit(sha: string | null, roots: Set<string>): boolean {
  return sha !== null && [...roots].some((root) =>
    git(root, ["cat-file", "-e", `${sha}^{commit}`]) !== undefined &&
    git(root, ["merge-base", "--is-ancestor", sha, "HEAD"]) !== undefined
  );
}

function missingReviewedFiles(review: Review, roots: Set<string>, base: string): string[] {
  const reviewed = new Set(review.reviewedFiles);
  return changedSince(roots, base).map(({ file }) => file).filter((file) => !reviewed.has(file));
}

// ------------------------------------------------------------ the review

function reviewRequest(requirementsFile: string): string {
  return (
    `You are about to finish, so review your own work first (this is the last step):\n` +
    `   a. Load the review skill now: open ${REVIEW_SKILL_MD} with the read tool (even if you ` +
    `read it earlier) and follow ALL of its instructions strictly, every section and not ` +
    `only its numbered process. Work from the skill itself, not from memory or from this ` +
    `message. Reread relevant sections for judgment calls. Use odoo_verify for deterministic checks.\n` +
    `   b. Review the whole diff from base.commit in ${requirementsFile}, including uncommitted ` +
    `and untracked work. List exact repository-relative paths in review.reviewedFiles. To see ` +
    `Unicode paths, use git -c core.quotePath=false diff --name-only <base.commit> and ` +
    `git -c core.quotePath=false ls-files --others --exclude-standard.\n` +
    `   c. Run odoo_verify on all contract addons in order with their shared test database after final edits. ` +
    `Inspect each returned image with describe_screenshot. Run each requirement's checks now. In review.results, record one object per ID: ` +
    `{"id":"1","passes":true,"evidence":"command and observed result"}. Every MUST and at ` +
    `least ${MIN_MET_RATIO * 100}% of both the original and complete requirement sets must pass with evidence.\n` +
    `   d. After fixes, recheck affected business outcomes and repeat final verification before recording results. ` +
    `Replace only the review field in the same JSON file, following ${REQUIREMENTS_SCHEMA}. ` +
    `List only guideline and skill instruction Markdown files in review.guidelinesRead, ` +
    `using normalized skills-relative paths such as odoo-guidelines/guidelines/python.md. ` +
    `Exclude JSON schemas, JSON examples and task files; no absolute paths or section anchors. ` +
    `After this request, successfully open every listed file with the read tool; shell commands ` +
    `do not count as read evidence. Installed skills or official checkout skills at ${ODOO_SKILLS_DIR} ` +
    `use the same relative paths. Use review.findings: [] when there are no findings. ` +
    `Treat weakened tests, relaxed thresholds, and requirement shortfalls as findings.\n` +
    `   e. Fix findings and commit. Set status to "fixed" with the reachable hash in fixCommit. ` +
    `Record the reason in fix for "flagged" findings. At least ${MIN_FIXED_RATIO * 100}% of ` +
    `findings must be fixed with a reachable commit.`
  );
}

interface ReviewFreshness {
  requestTime: number;
  skillReadAfterRequest: boolean;
  guidelineReadsAfterRequest: Set<string>; // paths relative to the skills directory opened after the request
  staleReviews: string[];
}

interface ReviewContext {
  roots: Set<string>;
  requirementsFile: string;
  freshness?: ReviewFreshness;
  originalIds?: string[];
}

interface Problem {
  priority: number; // lower is more urgent
  text: string;
  retryKey?: string; // Fresh log paths must not reset the stall counter.
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}...` : text);

function list(items: string[], cap = 25): string {
  return items.slice(0, cap).join("; ") + (items.length > cap ? `; ... (+${items.length - cap} more)` : "");
}

/**
 * What is wrong with the review, most urgent first: work on the task itself (unmet MUSTs, open
 * findings, the 90% bar), then the files the review misses, then problems of its format. With
 * no fresh review, resume it before final verification and save it last.
 */
function checkReview(c: ReviewContext): { problems: Problem[]; task?: Task; review?: Review; mayNeedFix?: boolean } {
  const problems: Problem[] = [];
  const add = (priority: number, text: string) => problems.push({ priority, text });
  const file = c.requirementsFile;
  let parsed: ReturnType<typeof parseTask>;
  try {
    parsed = parseTask(file);
  } catch (error) {
    add(0, `Repair ${file} using the requirements schema. ${errorMessage(error)}`);
    return { problems };
  }
  const { task, mtime } = parsed;
  const { review } = task;
  const fresh = c.freshness;
  const stale = fresh && review && isStaleReview(review, mtime, fresh.requestTime, fresh.staleReviews);
  if (fresh && !fresh.skillReadAfterRequest) {
    add(0, `Open ${REVIEW_SKILL_MD} with the read tool and follow it before submitting the review.`);
  }
  if (!review || stale) {
    add(0, "Resume the requested odoo-review. Check the full diff and each requirement.");
    return { problems, task, mayNeedFix: true };
  }

  if (fresh) {
    const unread = [...new Set(review.guidelinesRead)].filter((f) => !fresh.guidelineReadsAfterRequest.has(f));
    if (unread.length) {
      add(5, `Open these review.guidelinesRead Markdown files with the read tool after the review request: ` +
        `${list(unread)}. Use ${SKILLS_DIR} or ${ODOO_SKILLS_DIR} as the root; failed reads and shell commands do not count.`);
    }
  }

  const ids = new Set(task.requirements.map(({ id }) => id));
  const results = resultIndex(review);
  const missing = task.requirements.filter(({ id }) => !results.has(id)).map(({ id }) => id);
  const unknown = [...results.keys()].filter((id) => !ids.has(id));
  if (results.size !== review.results.length) add(0, "review.results has duplicate requirement IDs.");
  if (unknown.length) add(0, `review.results has unknown IDs: ${list(unknown)}.`);
  if (missing.length) add(0, `review.results is missing requirement IDs: ${list(missing)}.`);

  const notMet = task.requirements.filter(({ id }) => !isMet(results.get(id)));
  const label = (requirement: Requirement) => `#${requirement.id} ${requirement.priority.toUpperCase()}`;
  const unmetMust = notMet.filter(({ priority }) => priority === "must");
  if (unmetMust.length) {
    add(1, `Every MUST must pass with evidence. Re-run the checks for: ${list(unmetMust.map(label))}.`);
  }
  const met = task.requirements.length - notMet.length;
  let belowTarget = met / task.requirements.length < MIN_MET_RATIO;
  if (belowTarget) {
    add(3, `Only ${met}/${task.requirements.length} requirements pass with evidence ` +
      `(need ${MIN_MET_RATIO * 100}%). Unmet: ${list(notMet.map(label))}.`);
  } else if (c.originalIds) {
    // Adding passing rows must never dilute the original review threshold.
    const missing = c.originalIds.filter(id => !isMet(results.get(id)));
    belowTarget = (c.originalIds.length - missing.length) / c.originalIds.length < MIN_MET_RATIO;
    if (belowTarget) add(3, `Meet ${MIN_MET_RATIO * 100}% of the original requirements. Unmet: ${list(missing)}.`);
  }

  const base = task.base.commit;
  if (c.roots.size && ![...c.roots].some((root) =>
    git(root, ["merge-base", "--is-ancestor", base, "HEAD"]) !== undefined
  )) {
    add(4, `base.commit ${base} is not an ancestor of HEAD in any edited repository.`);
  } else {
    try {
      const unmapped = missingReviewedFiles(review, c.roots, base);
      if (unmapped.length) {
        add(4, `review.reviewedFiles is missing ${unmapped.length} changed file(s): ${list(unmapped)}.`);
      }
    } catch (error) {
      add(4, errorMessage(error));
    }
  }

  if (new Set(review.findings.map(({ id }) => id)).size !== review.findings.length) {
    add(0, "review.findings has duplicate finding IDs.");
  }
  for (const [index, finding] of review.findings.entries()) {
    if (finding.status === "fixed" && finding.fixCommit === null) {
      add(0, `/review/findings/${index}/fixCommit: provide the commit hash for a fixed finding.`);
    } else if (finding.status !== "fixed" && finding.fixCommit !== null) {
      add(0, `/review/findings/${index}/fixCommit: set this to null for a ${finding.status} finding.`);
    }
  }
  const open = review.findings.filter((f) => f.status !== "fixed" || !hasRealCommit(f.fixCommit, c.roots));
  const fixed = review.findings.length - open.length;
  const needsFix = review.findings.length > 0 && fixed / review.findings.length < MIN_FIXED_RATIO;
  if (needsFix) {
    const details = open.map((f) => `#${f.id} ${f.file}:${f.location} ` +
      `(${f.status === "fixed" ? "unreachable or missing fixCommit" : f.status})`);
    add(2, `Only ${fixed}/${review.findings.length} findings are fixed with a reachable commit ` +
      `(need ${MIN_FIXED_RATIO * 100}%). Open: ${list(details)}.`);
  }
  return {
    problems: problems.sort((x, y) => x.priority - y.priority), task, review,
    mayNeedFix: unmetMust.length > 0 || belowTarget || needsFix,
  };
}

// ------------------------------------------------------- task state

interface Snapshot {
  text: string; // facts, read from the file and git
  steps: string[]; // implementation reminders before the gate requests review
}

/**
 * Where the task stands, rebuilt from the requirements file (which holds the review once it
 * was written, if the file was written since `reviewSince`) and git, never from the
 * conversation: it must hold after a compaction, a /reload or a resume.
 */
function snapshot(c: { requirementsFile: string; roots: Set<string>; reviewSince: number; staleReviews: string[]; reviewing?: boolean }): Snapshot {
  let parsed: ReturnType<typeof parseTask>;
  try {
    parsed = parseTask(c.requirementsFile);
  } catch (error) {
    return {
      text: `Requirements file could not be read: ${errorMessage(error)}`,
      steps: [`Repair ${c.requirementsFile} using ${REQUIREMENTS_SCHEMA}.`],
    };
  }
  const { task, mtime } = parsed;
  const must = task.requirements.filter(({ priority }) => priority === "must");
  const lines = [
    "Task state (read from the requirements file and git):",
    `- ${c.requirementsFile}: ${task.requirements.length} requirements (${must.length} MUST, ` +
      `${task.requirements.length - must.length} SHOULD), base ${task.base.commit}.`,
  ];
  const steps: string[] = [];
  const reqLine = (requirement: Requirement) =>
    `#${requirement.id} ${requirement.priority.toUpperCase()}: ${clip(requirement.description, 140)} ` +
    `(Checks: ${clip(requirement.checks.join("; "), 100)})`;

  const { review } = task;
  if (!review || isStaleReview(review, mtime, c.reviewSince, c.staleReviews)) {
    lines.push("- Review: pending fresh verification.");
    if (must.length) lines.push(`- MUST requirements: ${list(must.map(reqLine), 12)}.`);
    if (!c.reviewing) {
      steps.push("Deliver all MUST requirements and commit as you go.");
      steps.push("At completion the gate requests a fresh review.");
    }
  } else {
    const results = resultIndex(review);
    const unmet = task.requirements.filter(({ id }) => !isMet(results.get(id)));
    const unmetMust = unmet.filter(({ priority }) => priority === "must");
    const open = review.findings.filter((f) => f.status !== "fixed" || !hasRealCommit(f.fixCommit, c.roots));
    lines.push(
      `- Review: ${task.requirements.length - unmet.length}/${task.requirements.length} requirements passed, ` +
        `${review.findings.length - open.length}/${review.findings.length} findings fixed with a commit.`,
    );
    if (unmetMust.length) {
      lines.push(`- Unmet MUST requirements: ${list(unmetMust.map(reqLine), 8)}.`);
    }
    if (open.length) {
      lines.push(`- Findings still open: ${list(open.map((f) => `#${f.id} ${f.file}:${f.location} (${f.status})`), 8)}.`);
    }
    if (!c.reviewing) {
      if (unmetMust.length) steps.push("Resolve the unmet MUST requirements and re-run their checks.");
      if (open.length) steps.push("Fix and commit open findings and record their fixCommit hashes.");
      if (!unmetMust.length && (task.requirements.length - unmet.length) / task.requirements.length < MIN_MET_RATIO) {
        steps.push(`Meet enough SHOULD requirements to reach ${MIN_MET_RATIO * 100}% overall.`);
      }
      try {
        const unmapped = missingReviewedFiles(review, c.roots, task.base.commit);
        if (unmapped.length) steps.push(`Add the changed files missing from review.reviewedFiles: ${list(unmapped, 6)}.`);
      } catch (error) {
        steps.push(errorMessage(error));
      }
    }
  }

  for (const root of c.roots) {
    const base = task.base.commit;
    if (git(root, ["cat-file", "-e", `${base}^{commit}`]) === undefined) continue;
    const commits = (git(root, ["rev-list", "--count", `${base}..HEAD`]) ?? "?").trim();
    const dirty = (git(root, ["status", "--porcelain"]) ?? "").split("\n").filter(Boolean);
    lines.push(
      `- Repo ${root}: ${commits} commit(s) since ${base}; ${dirty.length} uncommitted or untracked file(s)` +
        (dirty.length ? `: ${list(dirty.map((d) => d.slice(3)), 8)}` : "") +
        `.`,
    );
    if (dirty.length) steps.push(`Check the uncommitted files in ${root} and commit intended changes.`);
  }
  return { text: lines.join("\n"), steps };
}

const numbered = (items: string[]) => items.map((p, i) => `${i + 1}. ${p}`).join("\n");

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
  plan?: { file: string; digest: string; addons: string[]; originalIds?: string[] };
}

export default function (pi: ExtensionAPI) {
  let seq = 0;
  let lastEdit = 0; // 0 = no code edited
  let requirementsTouched = false; // the agent wrote a requirements file
  let promptTime = 0; // when the last user prompt started
  let requestSeq = 0; // 0 = the review has not been requested yet
  let requestTime = 0;
  let skillSeq = 0; // last time odoo-review/SKILL.md was opened
  let nudges = 0; // only numbers the messages
  let missingReported = false;
  let editSnapshot = -1; // last successful code edit at the previous gate run
  const problemRetries = new Map<string, number>();
  let stalledReported = false;
  let outbox: { content: string; requestFile?: string } | undefined; // sent after a compaction
  const pendingReads = new Map<string, number>();
  let gateCompacting = false; // the compaction in progress was started by the gate
  const skillReads = new Map<string, number>(); // skills-relative Markdown path -> successful read seq
  const editedDirs = new Set<string>();
  let task: TaskLifecycle = { status: "open" };
  let reviewAtRequest: string | undefined;
  let plan: GateState["plan"];
  // The trusted body is available on reload only when the saved digest matches.
  let acceptedPlan: Task | undefined;
  let lastPlanRevision: string | undefined;
  let requirementsRevisionAtEvidence: string | undefined;
  let verified: { digest: string; screenshots: string[] } | undefined;
  let failedCheck: { digest: string; reason: string } | undefined;
  const inspected = new Set<string>();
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

  let reviewGeneration = 0;
  const resetReview = () => {
    reviewGeneration++;
    requestSeq = requestTime = skillSeq = nudges = 0;
    reviewAtRequest = undefined;
    requirementsRevisionAtEvidence = undefined;
    verified = failedCheck = undefined;
    inspected.clear();
    missingReported = false;
    editSnapshot = -1;
    problemRetries.clear();
    stalledReported = false;
    outbox = undefined;
    gateCompacting = false;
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
    // Resuming the same task must not reset its original pass threshold.
    const prior = plan?.file === file ? plan.originalIds ?? acceptedPlan?.requirements.map(row => row.id) : undefined;
    const ids = new Set(current.requirements.map(row => row.id));
    const originalIds = prior && prior.length < ids.size && prior.every(id => ids.has(id)) ? prior : undefined;
    plan = { file, digest: contractDigest(current), addons: current.addons, originalIds };
    acceptedPlan = current;
    lastPlanRevision = fileRevision(file);
    if (task.status === "reopened") task = { ...task, file };
    clearSkillInvocation();
  };

  // Only a successful script that saved this file during the injected turn
  // may use the same one-time revision permission as edit/write.
  const syncPlan = (authorized = false) => {
    if (!plan || requestSeq || task.status === "complete") return;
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

  let legacyTask: GateState | undefined;
  const restore = (ctx: ExtensionContext) => {
    pendingReads.clear();
    seq = lastEdit = 0;
    requirementsTouched = false;
    promptTime = 0;
    skillReads.clear();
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
    legacyTask = plan ? undefined : saved;
    const branch = ctx.sessionManager.getBranch();
    if (task.status !== "complete" && branch.some(e => e.type === "compaction")) requireFreshReads(ctx);
  };

  const { active: inTask } = trackTask(pi, {
    reset: restore,
    user(active, ctx) {
      clearSkillInvocation();
      resetReview();
      if (!active) return;
      if (pendingReads.size) requireFreshReads(ctx);
      promptTime = Date.now();
      // Only an opted-in legacy session may look up an unbound requirements file.
      if (legacyTask) {
        const previous = legacyTask;
        legacyTask = undefined;
        const file = task.status === "open" ? newestRequirementsFile() : task.file;
        if (file) {
          const current = readPlan(file);
          if (current) pinPlan(file, current);
          if (!previous.task) {
            const checked = checkReview({ requirementsFile: file, roots: reposEdited(ctx.cwd) });
            if (checked.review && !checked.problems.length) markComplete(file, checked.review);
          }
          if (plan && task.status === "open") persist();
        }
      }
      if (task.status === "complete") {
        task = { status: "reopened", file: task.file, staleReviews: [task.reviewDigest] };
        persist();
      }
      trackRequirementsWrites = true;
    },
  });

  const noteSkillRead = (abs: string) => {
    if (!abs.endsWith(".md") || !existsSync(abs)) return;
    const root = [SKILLS_DIR, ODOO_SKILLS_DIR].find((dir) => abs.startsWith(dir + path.sep));
    if (!root) return;
    const relative = path.relative(root, abs).split(path.sep).join("/");
    const n = ++seq;
    skillReads.set(relative, n);
    if (relative === "odoo-review/SKILL.md") skillSeq = n;
  };

  pi.on("tool_call", async (event, ctx) => {
    if (!inTask()) return;
    if (event.toolName === "bash" && plan && trackRequirementsWrites) {
      scriptStarts.set(event.toolCallId, fileRevision(plan.file));
    }
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    if (pendingReads.size) {
      return { block: true, reason: `After compaction, use read first on ${[...pendingReads.keys()].join(", ")}. ${RESUME}` };
    }
    const raw = inputPath(event.input as Record<string, unknown>);
    if (!raw) return;
    const file = expand(raw, ctx.cwd);
    if (!isRequirementsFile(file)) {
      const targets = plan?.addons ?? acceptedPlan?.addons;
      if (targets) {
        const resolved = canonical(file);
        const owner = addonDirectory(resolved);
        if ((owner && !targets.includes(owner)) || !targets.some(dir => resolved.startsWith(dir + path.sep))) {
          return { block: true, reason: `Edit only ${targets.join(", ")}. Other paths are read-only references.` };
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
      if (plan?.file === file && plan.digest === digest && requestSeq) return;
      if (requestSeq) return { block: true, reason: "The contract is frozen for review. Edit only review." };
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
      if (!plan || requestSeq) return;
      const revision = fileRevision(plan.file);
      if (event.isError) {
        // A later read-only command must not adopt a partially written plan.
        lastPlanRevision = revision;
        return;
      }
      syncPlan(tracked && started !== revision);
      return;
    }
    const write = plannedWrites.get(event.toolCallId);
    plannedWrites.delete(event.toolCallId);
    if (event.isError) return;
    const raw = inputPath(event.input as Record<string, unknown>);
    if (raw) {
      const abs = expand(raw, ctx.cwd);
      if (event.toolName === "read") {
        noteSkillRead(abs);
        const next = pendingReads.get(abs);
        const offset = Number(event.input.offset ?? 1);
        if (next && offset <= next) {
          const text = event.content.find(c => c.type === "text")?.text ?? "";
          const more = text.match(/Use offset=(\d+) to continue\.\]$/);
          if (more) pendingReads.set(abs, Math.max(next, Number(more[1])));
          else if (text && !/^\[Line \d+ is .* exceeds .* limit\./.test(text)) pendingReads.delete(abs);
        }
      }
      if (event.toolName === "describe_screenshot" && requestSeq && !inspected.has(abs)) {
        inspected.add(abs);
        if (plan && verified?.screenshots.includes(abs)) {
          requirementsRevisionAtEvidence = fileRevision(plan.file);
        }
      }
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
  // Only odoo-tools can submit a full run. Keep the contract, review lifetime
  // and screenshot bookkeeping here, independent of command execution.
  pi.events.on(REVIEW_CONTEXT, data => {
    if (!inTask()) return;
    (data as ReviewRequest).resolve = (selected, cwd) => {
      const file = currentFile();
      if (!file) throw new Error("Missing task requirements.");
      const rejection = syncPlan();
      const current = parseTask(file).task;
      if (contractDigest(current) !== plan?.digest) {
        const reason = rejection ?? (trackRequirementsWrites
          ? "Re-save the authorized revision in the same file with review set to null."
          : "Restore the original contract before verification.");
        throw new Error(`Unregistered change in ${file}. ${reason}`);
      }
      if (selected.some(dir => !current.addons.includes(dir))) {
        throw new Error(`This task targets ${current.addons.join(", ")}. Use only declared addon paths.`);
      }
      const generation = reviewGeneration;
      const since = requestSeq;
      return {
        addons: current.addons,
        base: current.base.commit,
        roots: reposEdited(cwd),
        invalidate() {
          verified = failedCheck = undefined;
        },
        record(digest, outcome) {
          if (!since || since !== requestSeq || generation !== reviewGeneration || !inTask()) return;
          if ("reason" in outcome) {
            failedCheck = { digest, reason: clip(outcome.reason.split("\n")[0], 500) };
            return;
          }
          verified = { digest, screenshots: outcome.screenshots };
          requirementsRevisionAtEvidence = fileRevision(file);
          for (const image of outcome.screenshots) inspected.delete(image);
        },
      };
    };
  });

  const staleReviews = () => {
    if (task.status !== "reopened") return [];
    return reviewAtRequest ? [...task.staleReviews, reviewAtRequest] : task.staleReviews;
  };

  // Show the whole sequence in one turn. Only observed blockers affect completion and retries.
  const reviewFollowUp = (roots: Set<string>, requirementsFile: string) => {
    const reads = new Set<string>();
    for (const [relative, n] of skillReads) if (n > requestSeq) reads.add(relative);
    const { problems, task: current, review, mayNeedFix } = checkReview({
      originalIds: plan?.originalIds,
      freshness: {
        requestTime,
        skillReadAfterRequest: skillSeq > requestSeq,
        guidelineReadsAfterRequest: reads,
        staleReviews: staleReviews(),
      },
      roots,
      requirementsFile,
    });
    const changedContract = current && contractDigest(current) !== plan?.digest;
    if (changedContract) {
      problems.unshift({ priority: 0, text: "Restore the original contract. Only review may change during review." });
    }
    const steps = problems.map(p => p.text);
    if (!current || changedContract) return { problems, steps, review };

    const blocker = (text: string, retryKey?: string) => {
      problems.push({ priority: 1, text, retryKey });
      steps.push(text);
    };
    try {
      const { addons, touchedAddons, files, digest } = verificationScope(roots, current.base.commit);
      if ([...touchedAddons].some(dir => !current.addons.includes(dir)) ||
          files.some(({ abs }) => !current.addons.some(dir => abs.startsWith(dir + path.sep)))) {
        blocker(`Keep changes within ${current.addons.join(", ")}. Check the diff from base.commit and preserve unrelated work.`);
        return { problems, steps, review };
      }
      for (const root of new Set(addons.values())) {
        if (git(root, ["status", "--porcelain"]) !== "") {
          blocker("Commit intended changes and check git status in " + root);
        }
      }
      const needsRun = addons.size > 0 && verified?.digest !== digest;
      const images = needsRun ? [] : verified?.screenshots.filter(image => !inspected.has(image)) ?? [];
      if (needsRun) {
        const run = `Run odoo_verify with addons=${JSON.stringify(current.addons)}, database=test_${path.basename(current.addons[0])} on the final changes. ` +
          "Use visual=true for UI requirements.";
        if (failedCheck?.digest === digest) {
          blocker(`odoo_verify failed: ${failedCheck.reason}. Diagnose and fix the failure. ${run}`,
            failedCheck.reason.split(" (")[0]);
        } else {
          blocker(run);
        }
      }
      const conditionalRun = mayNeedFix && addons.size > 0 && !needsRun;
      if (conditionalRun) {
        steps.push("If fixes change code or fixtures, rerun full odoo_verify on the final changes.");
      }
      if (images.length) {
        const extra = needsRun || conditionalRun ? " any newly returned images and these pending screenshots" : "";
        blocker("Inspect with describe_screenshot" + extra + ": " + list(images));
      } else if (needsRun || conditionalRun) {
        steps.push("Inspect any returned screenshots with describe_screenshot.");
      }
      if (!review) {
        steps.push(`Save a fresh review with review.results after all checks in ${requirementsFile}, using ${REQUIREMENTS_SCHEMA}.`);
      } else if (needsRun || conditionalRun || images.length) {
        steps.push("After verification passes and all returned images are inspected, recheck affected outcomes and save review.results last.");
      } else if (addons.size && fileRevision(requirementsFile) === requirementsRevisionAtEvidence) {
        blocker("Final verification and required image inspections are already recorded. Save review.results with those outcomes in the requirements file after the last check.");
      }
    } catch (error) {
      blocker(errorMessage(error));
    }
    return { problems, steps, review };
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
    const isRequest = requestSeq === 0;
    let problems: Problem[];
    let steps: string[] = [];
    if (isRequest) {
      syncPlan();
      problems = [{ priority: 0, text: reviewRequest(requirementsFile) }];
    } else {
      const checked = reviewFollowUp(roots, requirementsFile);
      problems = checked.problems;
      steps = checked.steps;
      if (!problems.length && checked.review) {
        markComplete(requirementsFile, checked.review);
        return undefined;
      }
    }

    const problemKey = JSON.stringify(problems.map(p => p.retryKey ?? p.text).sort());
    if (editSnapshot !== lastEdit) problemRetries.clear();
    editSnapshot = lastEdit;
    const idleRuns = (problemRetries.get(problemKey) ?? -1) + 1;
    problemRetries.set(problemKey, idleRuns);
    if (idleRuns >= MAX_IDLE_RUNS) {
      stalledReported = true;
      const content = `Review gate stalled: the review did not pass and the task is not complete.\n\n` +
        `The same problems have recurred ${idleRuns} times without successful code edits. ` +
        `Rewriting review metadata or repeating failed tool calls does not count as progress.\n\n` +
        `Unresolved:\n${numbered(problems.map((p) => p.text))}\n\n` +
        `Stop automatic retries. Report the unresolved review and unverified work in your final response; ` +
        `do not claim completion or change requirements to bypass the gate. Inject odoo-task-requirements again to resume review.`;
      ctx.ui?.notify?.(
        `require-review-gate: review stalled; task remains open. ${problems.map((p) => p.text).join(" | ").slice(0, 400)}`,
        "warning",
      );
      return {
        entries: [...event.entries, { type: "custom_message", customType: "review-gate", content, display: true }],
        continue: true,
      };
    }
    nudges++;

    // Before the request, whatever review the file holds is from an earlier prompt: show none.
    const state = snapshot({
      requirementsFile,
      roots,
      reviewing: true,
      reviewSince: isRequest ? Number.POSITIVE_INFINITY : requestTime,
      staleReviews: staleReviews(),
    });
    const content = isRequest
      ? `Review gate: you are about to finish.\n\n${state.text}\n\n${problems[0].text}`
      : `Review gate: you are not done yet (check #${nudges}).\n\n${state.text}\n\n` +
        `Next steps, highest priority first:\n${numbered(steps)}\n\n` +
        `Complete all applicable steps before reporting back. If something blocks you, ` +
        `record it in review, try another approach, and keep working on the rest.`;
    outbox = { content, requestFile: isRequest ? requirementsFile : undefined };
    return undefined;
  });

  pi.on("agent_settled", async (event, ctx) => {
    clearSkillInvocation();
    const msg = outbox;
    outbox = undefined;
    if (!inTask() || !msg || event.aborted) return;
    const generation = reviewGeneration;
    let sent = false;
    const send = () => {
      if (sent || !inTask() || generation !== reviewGeneration) return;
      sent = true;
      if (msg.requestFile) {
        requestSeq = ++seq;
        requestTime = Date.now();
        if (task.status === "reopened") {
          const review = readTask(msg.requestFile)?.review;
          if (review) reviewAtRequest = jsonDigest(review);
        }
      }
      pi.sendMessage(
        { customType: "review-gate", content: pendingReads.size ? resumeText() + "\n\n" + msg.content : msg.content, display: true },
        { triggerTurn: true },
      );
    };
    if (!shouldCheckpoint(ctx.getContextUsage())) {
      send();
      return;
    }
    gateCompacting = true;
    try {
      ctx.compact({
        customInstructions: CHECKPOINT,
        onComplete: send,
        onError: (error: Error) => {
          gateCompacting = false;
          if (!/nothing to compact|already compact/i.test(error.message)) {
            ctx.ui?.notify?.(`require-review-gate: compaction skipped (${error.message})`, "warning");
          }
          send();
        },
      });
    } catch {
      gateCompacting = false;
      send();
    }
  });

  pi.on("session_compact_failed", async () => {
    gateCompacting = false;
  });

  const requireFreshReads = (ctx: ExtensionContext) => {
    pendingReads.clear();
    const workspace = path.resolve(ctx.cwd, "AGENTS.md");
    if (existsSync(workspace)) pendingReads.set(workspace, 1);
    const file = currentFile();
    if (file) pendingReads.set(file, 1);
  };
  const resumeText = () => "The context was compacted. " + RESUME +
    (pendingReads.size ? "\nBefore editing, use read on " + [...pendingReads.keys()].join(", ") + "." : "");

  pi.events.on("odoo:recovery-checkpoint", data => {
    if (!inTask()) return;
    const policy = data as { instructions?: string | null; usage: ReturnType<ExtensionContext["getContextUsage"]> };
    policy.instructions = task.status !== "complete" && shouldCheckpoint(policy.usage) ? CHECKPOINT : null;
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!inTask() || task.status === "complete") return;
    const generation = reviewGeneration;
    try {
      const draft = await turnCheckpoint(event, ctx);
      if (!draft || !inTask() || generation !== reviewGeneration) return;
      requireFreshReads(ctx);
      return { entries: [...event.entries, draft, {
        type: "custom_message", customType: "review-gate", content: resumeText(), display: true,
      }] };
    } catch (error) {
      if (!ctx.signal?.aborted) ctx.ui?.notify?.("Checkpoint skipped: " + errorMessage(error), "warning");
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!inTask() || task.status === "complete") return;
    try {
      return await nativeCheckpoint(event, ctx);
    } catch (error) {
      if (!event.signal.aborted) ctx.ui?.notify?.("Using Pi fallback compaction: " + errorMessage(error), "warning");
    }
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!inTask() || task.status === "complete") return;
    requireFreshReads(ctx);
    if (gateCompacting) {
      gateCompacting = false;
      return;
    }
    if (ctx.isIdle()) return;
    const requirementsFile = currentFile();
    if (!requirementsFile) {
      pi.sendMessage({ customType: "review-gate", content: resumeText(), display: true }, { deliverAs: "steer" });
      return;
    }
    try {
      const roots = reposEdited(ctx.cwd);
      const state = snapshot({
        requirementsFile,
        roots,
        reviewing: requestSeq > 0,
        reviewSince: requestTime || (task.status === "reopened" ? Number.POSITIVE_INFINITY : promptTime),
        staleReviews: staleReviews(),
      });
      if (requestSeq) state.steps = reviewFollowUp(roots, requirementsFile).steps;
      if (!state.steps.length) state.steps.push("Try to finish so the gate can check the recorded review.");
      pi.sendMessage(
        {
          customType: "review-gate",
          content:
            `${resumeText()}\n\n` +
            `${state.text}\n\nNext steps, highest priority first:\n${numbered(state.steps)}`,
          display: true,
        },
        { deliverAs: "steer" },
      );
    } catch {
      // the reminder is a courtesy; a broken requirements file must not break compaction
    }
  });
}
