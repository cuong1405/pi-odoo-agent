import { git } from "./scope.ts";
export const RESUME = "**Never base any decision on memory.** Check the relevant sources first.";

// Git is only a signal to reset context. No commit history enters the review verdict.
export function featureBoundary() {
  let start: { addon: string; head: string } | undefined;
  return {
    reset() { start = undefined; },
    begin(addon: string) {
      if (start) return;
      const head = git(addon, ["rev-parse", "--verify", "HEAD"])?.trim();
      if (head) start = { addon, head };
    },
    finish(addon?: string) {
      const before = start;
      start = undefined;
      if (!before || !addon || before.addon !== addon) return false;
      const head = git(addon, ["rev-parse", "--verify", "HEAD"])?.trim();
      if (!head || head === before.head) return false;
      const action = git(addon, ["reflog", "-1", "--format=%gs", "HEAD"]);
      return action ? /^commit(?: \(.*?\))?:/.test(action) :
        git(addon, ["merge-base", "--is-ancestor", before.head, head]) !== undefined;
    },
  };
}
