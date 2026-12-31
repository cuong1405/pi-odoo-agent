import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

// Pi loads extensions separately. Exchange the live review context over its
// event bus, never via model inputs, persisted tool messages or module globals.
export const REVIEW_CONTEXT = "odoo:review-context";
export type ReviewContext = {
  implementing: boolean;
  protectedPlan: string;
  claimVerification?: () => void;
  testing?: {
    directory: string; addons: string[]; base: string;
  };
  addons: string[];
  base: string | undefined;
  roots: Set<string>;
};

export function writeFence(directories: string[], protectedPlan: string) {
  const rights = "write-file,truncate,remove-dir,remove-file,make-dir,make-reg,make-sock,make-fifo,make-sym,make-char,make-block,refer";
  const args = ["/usr/bin/setpriv", "--no-new-privs", "--landlock-access", "fs:" + rights,
    "--landlock-rule", "path-beneath:write-file:/dev/null"];
  const scratch = [protectedPlan, ...directories].some(dir => dir.startsWith("/tmp/")) ? [] : ["/tmp"];
  for (const dir of [...directories, ...scratch]) {
    if (!existsSync(dir)) continue;
    if (canonical(dir) !== dir || protectedPlan.startsWith(dir + path.sep)) throw new Error("Unsafe write root: " + dir);
    args.push("--landlock-rule", `path-beneath:${rights}:${dir}`);
  }
  return [...args, "--"];
}

export function implementationCommand(command: string, addons: string[], plan: string) {
  const shell = (args: string[]) => args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  if (!/^pi-(branch|commit)\b/.test(command)) {
    return shell([...writeFence(addons, plan), "/bin/bash", "-c", command]);
  }
  const root = addonRepo(addons[0]);
  if (!root) throw new Error("Missing task repository.");
  const metadata = path.join(root, ".git");
  const gitCommand = (...args: string[]) => shell([...writeFence([metadata], plan), "/usr/bin/git", "-C", root,
    "--literal-pathspecs", ...args]);
  const branch = /^pi-branch ([a-zA-Z0-9_][a-zA-Z0-9_./-]*)$/.exec(command);
  if (branch) return gitCommand("switch", "-c", branch[1]);
  const [header, ...body] = command.split("\n");
  const files = header.split(/\s+/).slice(1);
  const message = body.join("\n").trim();
  if (!header.startsWith("pi-commit ") || !message || !files.length || files.some(file =>
    !addons.some(dir => file.startsWith(dir + path.sep)) || canonical(file) !== file || file.split("/").includes(".git"))) {
    throw new Error("Use pi-branch NAME or pi-commit ABSOLUTE_FILE ... followed by the commit message on the next line.");
  }
  const current = git(root, ["branch", "--show-current"])?.trim();
  if (!current || current === "main") throw new Error("Create a task branch before committing.");
  return gitCommand("add", "--", ...files) + " && " + gitCommand("commit", "--only", "-m", message, "--", ...files);
}
export type ReviewRequest = {
  resolve?: (addons: string[], cwd: string) => ReviewContext;
};

export function implementationBlock(name: string, action?: unknown) {
  if (["read", "ls", "grep", "find", "bash", "edit", "write", "odoo_shell"].includes(name)) return;
  if (name === "odoo_source" && (action === "check-diff" ||
      (typeof action === "string" && /^(python|js)-(lint|format)-(diff|all)$/.test(action)))) return;
  return "Implementation allows only odoo_source checks, lint, formatting and focused odoo_shell probes. Write tests and hand off without running the suite.";
}

export function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

export function repoRoot(dir: string): string | undefined {
  return existsSync(dir) ? git(dir, ["rev-parse", "--show-toplevel"])?.trim() : undefined;
}

/** Resolve existing ancestors too, so new addon paths cannot escape through a symlink. */
export function canonical(file: string): string {
  if (existsSync(file)) return realpathSync(file);
  return path.join(canonical(path.dirname(file)), path.basename(file));
}

// A planned addon and its parent directories may not exist yet.
export function addonRepo(dir: string) {
  while (!existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
  return repoRoot(dir);
}

export function addonRoot(addons: string[], checkout: string): string {
  if (!Array.isArray(addons) || !addons.length) throw new Error("Supply addons as a nonempty array.");
  const names = new Set<string>();
  const roots = new Set<string>();
  for (const dir of addons) {
    const name = path.basename(dir);
    if (!path.isAbsolute(dir) || canonical(dir) !== dir || !/^[a-z_][a-z0-9_]{0,57}$/.test(name) ||
        ["all", "base"].includes(name) || dir === checkout || dir.startsWith(checkout + path.sep)) {
      throw new Error("Use canonical absolute custom addon paths in addons.");
    }
    if (names.has(name) || addons.some(other => dir.startsWith(other + path.sep))) {
      throw new Error("Use distinct, non-overlapping addons with unique module names.");
    }
    names.add(name);
    const root = addonRepo(dir);
    if (!root) throw new Error("Each addon must belong to a Git repository.");
    roots.add(root);
  }
  if (roots.size !== 1) throw new Error("Keep all addons in one Git repository.");
  return [...roots][0];
}

/** Files changed since `base` (committed, uncommitted and untracked), per repo root. */
export function changedSince(roots: Set<string>, base: string): { root: string; file: string }[] {
  const out: { root: string; file: string }[] = [];
  for (const root of roots) {
    if (git(root, ["cat-file", "-e", `${base}^{commit}`]) === undefined) continue;
    const tracked = git(root, ["diff", "--no-renames", "--name-only", "-z", base, "--"]);
    const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (tracked === undefined || untracked === undefined) {
      throw new Error(`Cannot list changed files in ${root}`);
    }
    for (const f of new Set([...tracked.split("\0"), ...untracked.split("\0")])) {
      if (f) out.push({ root, file: f });
    }
  }
  return out;
}

/** A new or deleted manifest identifies its addon even when absent on disk. */
export function addonDirectory(file: string, root?: string): string | undefined {
  if (path.basename(file) === "__manifest__.py") return path.dirname(file);
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "__manifest__.py"))) return dir;
    if (dir === root || path.dirname(dir) === dir) return undefined;
  }
}

/** Hash actual task inputs, including untracked and deleted files. A commit
 * alone doesn't invalidate tests, but another edit to a reviewed file does. */
export function verificationScope(roots: Set<string>, base: string) {
  const hash = createHash("sha256").update(base);
  const addons = new Map<string, string>();
  const touchedAddons = new Set<string>();
  const files = changedSince(roots, base).map(({ root, file }) => ({ root, abs: path.join(root, file) }));
  files.sort((a, b) => a.abs.localeCompare(b.abs));
  for (const { root, abs } of files) {
    const dir = addonDirectory(abs, root);
    if (dir) touchedAddons.add(dir);
    if (/\.(md|rst|txt)$/i.test(abs) && !abs.includes("/static/")) continue;
    hash.update(JSON.stringify([abs, existsSync(abs) ? createHash("sha256").update(readFileSync(abs)).digest("hex") : null]));
    if (dir && existsSync(path.join(dir, "__manifest__.py"))) addons.set(dir, root);
  }
  return { addons, touchedAddons, files, digest: hash.digest("hex") };
}
