import { git } from "./scope.ts";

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
    finish() {
      const before = start;
      start = undefined;
      if (!before) return false;
      const { addon } = before;
      const head = git(addon, ["rev-parse", "--verify", "HEAD"])?.trim();
      if (!head || head === before.head) return false;
      const action = git(addon, ["reflog", "-1", "--format=%gs", "HEAD"]);
      return action ? /^commit(?: \(.*?\))?:/.test(action) :
        git(addon, ["merge-base", "--is-ancestor", before.head, head]) !== undefined;
    },
  };
}
