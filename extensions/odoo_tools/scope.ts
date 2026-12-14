import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// Pi loads extensions separately. Exchange the live review context over its
// event bus, never via model inputs, persisted tool messages or module globals.
export const REVIEW_CONTEXT = "odoo:review-context";
export type ReviewContext = {
  base: string;
  roots: Set<string>;
  invalidate: () => void;
  record: (digest: string, outcome: { screenshots: string[] } | { reason: string }) => void;
};
export type ReviewRequest = {
  resolve?: (addon: string, cwd: string) => ReviewContext;
};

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

/** Hash actual task inputs, including untracked and deleted files. A commit
 * alone doesn't invalidate tests, but another edit to a reviewed file does. */
export function verificationScope(roots: Set<string>, base: string) {
  const hash = createHash("sha256").update(base);
  const addons = new Map<string, string>();
  const files = changedSince(roots, base).map(({ root, file }) => ({ root, abs: path.join(root, file) }));
  files.sort((a, b) => a.abs.localeCompare(b.abs));
  for (const { root, abs } of files) {
    if (/\.(md|rst|txt)$/i.test(abs) && !abs.includes("/static/")) continue;
    hash.update(JSON.stringify([abs, existsSync(abs) ? createHash("sha256").update(readFileSync(abs)).digest("hex") : null]));
    for (let dir = path.dirname(abs); ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, "__manifest__.py"))) {
        addons.set(dir, root);
        break;
      }
      if (dir === root || path.dirname(dir) === dir) break;
    }
  }
  return { addons, digest: hash.digest("hex") };
}
