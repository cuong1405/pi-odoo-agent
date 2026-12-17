/**
 * Resume Kilo sessions after Pi's own retry loop settles. Kilo's signed-in free-model
 * allowance uses an hourly account window. The rejection provides no reset time.
 * Check every ten minutes for up to seventy minutes and resume without compaction.
 *
 * Other transient Kilo errors keep the shorter backoff and can compact before resuming.
 * Resume with a custom message so require-review-gate keeps its current review stage.
 *
 * This extension uses the official Kilo Pi provider. PI_AUTO_RECOVER_MAX and
 * PI_AUTO_RECOVER_COOLDOWN_S tune the shorter backoff.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "auto-recover";
const STATUS_KEY = "auto-recover";
const KILO_PROVIDER = "kilo";
const KILO_INSTALL = "pi install git:github.com/Kilo-Org/kilo-pi-provider";
const HOURLY_RETRY_S = 600;
const HOURLY_MAX_RECOVERIES = 7;
/** Below this context size a compaction only costs a model call. */
const COMPACT_MIN_TOKENS = 20_000;
const MAX_WAIT_S = 600;
const COMPACT_INSTRUCTIONS =
  "Never base any decision on memory or this summary. Recheck sources before acting. " +
  "Checkpoint after a provider error interrupted a long task. Keep: the task and the path of " +
  "its requirements file if there is one, every file changed and commit made, the commands and " +
  "tests run with their results, open problems, decision rationale, failed approaches and the next step. " +
  "Drop exploration and long tool output. Discard transient provider errors and invented constraints.";

// Kilo's signed-in gateway response and the older wording in its public API docs.
const KILO_HOURLY_LIMIT =
  /\b(?:rate limit exceeded for free models|free model usage limit reached)\b/i;
const KILO_ANONYMOUS_LIMIT = /\bPROMOTION_MODEL_LIMIT_REACHED\b/i;

// Pi can collapse both Kilo account limits to this message. On a free model, allow
// enough time for the hourly quota when the remaining error lacks that distinction.
const KILO_BARE_RATE_LIMIT = /^(?:kilo api error \(429\):\s*)?(?:429:?\s*)?["']?rate limit exceeded[.!]?["']?$/i;

/** Waiting cannot fix these errors. */
const PERMANENT: RegExp[] = [
  // Invalid requests, credentials, billing, and missing models.
  /\b(?:status|code|http|api error)\D{0,4}(?:400|401|402|403|404|422)\b/i,
  /^\W*(?:error\W+)?(?:400|401|402|403|404|422)\b/i,
  /\b(?:unauthori[sz]ed|forbidden)\b/i,
  /\b(?:invalid|incorrect|missing|expired|revoked)\s+(?:api[\s_-]*)?(?:key|token|credentials?)\b/i,
  /\bno\s+(?:api[\s_-]*key|credentials?)\b/i,
  /\bnot\s+authenticated\b|\bauthentication\s+(?:failed|error|required)\b/i,
  /\binsufficient (?:balance|credits)\b/i,
  /\bmodel\b[^.\n]{0,60}\b(?:not\s+found|does\s+not\s+exist)\b/i,
  /\bunknown\s+model\b|\bno\s+such\s+model\b/i,
];

const looksPermanent = (error: string | undefined) =>
  !!error && PERMANENT.some((re) => re.test(error));

const clip = (text: string, max: number) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}...` : one;
};

const envNumber = (name: string, fallback: number, min: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
};

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  ctx: ExtensionContext;
}

export default function (pi: ExtensionAPI) {
  const enabled = !/^(?:0|false|off|no)$/i.test((process.env.PI_AUTO_RECOVER ?? "").trim());
  const maxRecoveries = Math.floor(envNumber("PI_AUTO_RECOVER_MAX", 3, 1));
  const baseWaitS = envNumber("PI_AUTO_RECOVER_COOLDOWN_S", 60, 0);
  if (!enabled) return;

  let pending: Pending | undefined; // the recovery waiting for its timer
  const attempts = { hourly: 0, transient: 0 };
  let activityVersion = 0; // model changes and new runs invalidate in-flight recovery callbacks
  let settleOutcome: string | undefined; // Pi's outcome of the run that is settling
  let lastProvider: string | undefined;
  let lastError: string | undefined; // error text of the last assistant message, if it failed

  const tell = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error") => {
    try {
      if (ctx.hasUI) ctx.ui.notify(`auto-recover: ${text}`, level);
    } catch {
      // a notification is a courtesy; never let it break the session
    }
  };

  const clearStatus = (ctx: ExtensionContext) => {
    try {
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    } catch {
      // see tell()
    }
  };

  /** Drop the recovery that is waiting for its timer, if any. */
  const cancel = (ctx: ExtensionContext) => {
    const mine = pending;
    pending = undefined;
    if (!mine) return;
    clearTimeout(mine.timer);
    clearStatus(ctx);
  };

  const resetAttempts = () => {
    attempts.hourly = 0;
    attempts.transient = 0;
  };

  const reset = (ctx: ExtensionContext) => {
    activityVersion++;
    cancel(ctx);
    resetAttempts();
    settleOutcome = undefined;
    lastProvider = undefined;
    lastError = undefined;
  };

  const nudge = (attempt: number, max: number, error: string | undefined, compacted: boolean) =>
    `Auto-recover: the previous run stopped on a Kilo error` +
    `${error ? ` (${clip(error, 200)})` : ""} after Pi's own retries` +
    `${compacted ? ", and the session was compacted before resuming" : ""} ` +
    `(recovery ${attempt} of ${max}). Re-read the task requirements file (if the task has ` +
    `one) and \`git status\`, check your progress against them, and continue with the next ` +
    `unfinished step. If everything is done, finish so the review gate runs. Do not change your ` +
    `approach because of the error.`;

  /** The timer ran out: compact when the context is big, then start the turn. */
  const recover = (mine: Pending, attempt: number, max: number, error: string | undefined, hourly: boolean) => {
    if (pending !== mine) return;
    pending = undefined;
    const ctx = mine.ctx;
    clearStatus(ctx);
    try {
      if (ctx.model?.provider !== KILO_PROVIDER || !ctx.isIdle()) return;
    } catch {
      return; // the context belongs to a replaced session
    }
    const startedAt = activityVersion;
    let resumed = false;
    const resume = (compacted: boolean) => {
      if (resumed) return;
      resumed = true;
      try {
        if (activityVersion !== startedAt || !ctx.isIdle()) return;
        pi.sendMessage(
          {
            customType: CUSTOM_TYPE,
            content: nudge(attempt, max, error, compacted),
            display: true,
            details: { attempt, max, error: error ? clip(error, 500) : undefined },
          },
          { triggerTurn: true },
        );
      } catch (failure) {
        tell(ctx, `could not resume the session (${(failure as Error)?.message ?? failure})`, "error");
      }
    };

    if (hourly) {
      resume(false);
      return;
    }

    let usage: ReturnType<ExtensionContext["getContextUsage"]>;
    try {
      usage = ctx.getContextUsage();
    } catch {
      usage = undefined;
    }
    // A managed task can supply its own instructions or decline compaction.
    const policy: { usage: typeof usage; instructions?: string | null } = { usage };
    pi.events.emit("odoo:recovery-checkpoint", policy);
    if (policy.instructions === null ||
        (policy.instructions === undefined && usage?.tokens != null && usage.tokens < COMPACT_MIN_TOKENS)) {
      resume(false);
      return;
    }
    try {
      ctx.compact({
        customInstructions: policy.instructions ?? COMPACT_INSTRUCTIONS,
        onComplete: () => resume(true),
        onError: (failure: Error) => {
          if (!/nothing to compact|already compact/i.test(failure.message)) {
            tell(ctx, `compaction failed (${clip(failure.message, 200)}), resuming without it`, "warning");
          }
          resume(false);
        },
      });
    } catch (failure) {
      const why = clip((failure as Error)?.message ?? String(failure), 200);
      tell(ctx, `compaction failed (${why}), resuming without it`, "warning");
      resume(false);
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    reset(ctx);
    if (!ctx.modelRegistry.getProvider(KILO_PROVIDER)) {
      const warning = `Kilo provider is unavailable. Run \`${KILO_INSTALL}\` or enable it in pi config, then reload Pi.`;
      if (ctx.hasUI) tell(ctx, warning, "warning");
      else console.warn(`auto-recover: ${warning}`);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    reset(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    reset(ctx);
  });

  // Any run that starts (the human's prompt, the review gate's message, ...) replaces a recovery
  // that is still waiting; a prompt typed by the human also starts the counting again.
  pi.on("before_agent_start", async (event, ctx) => {
    activityVersion++;
    cancel(ctx);
    if (event.messageType === "user") resetAttempts();
    return undefined;
  });

  pi.on("message_end", async (event) => {
    const { message } = event;
    if (message.role !== "assistant") return undefined;
    lastProvider = message.provider;
    if (message.stopReason === "error") {
      lastError = message.errorMessage?.trim() || "unknown provider error";
    } else {
      lastError = undefined;
      if (message.provider === KILO_PROVIDER && message.stopReason !== "aborted") resetAttempts();
    }
    return undefined;
  });

  // Pi's own verdict on the run that is about to settle ("completed" | "aborted" | "error").
  pi.on("agent_before_settle", async (event) => {
    settleOutcome = event.outcome;
    return undefined;
  });

  pi.on("agent_settled", async (event, ctx) => {
    const outcome = settleOutcome;
    const error = lastError;
    const provider = lastProvider;
    settleOutcome = undefined;
    lastError = undefined;
    lastProvider = undefined;
    if (event.aborted) return;
    const model = ctx.model;
    if (model?.provider !== KILO_PROVIDER || (provider && provider !== KILO_PROVIDER)) return;
    // No outcome means the run ended without reaching the boundary (a thrown error): fall back
    // to the last assistant message.
    const failed = outcome === "error" || (outcome === undefined && error !== undefined);
    if (!failed) return;
    if (ctx.mode === "print" || ctx.mode === "json") return; // nothing would wait for the timer

    if (error && KILO_ANONYMOUS_LIMIT.test(error)) {
      tell(ctx, "Kilo's signed-out quota is exhausted. Run /login kilo or wait for the reset, then send a prompt.", "warning");
      return;
    }
    if (looksPermanent(error)) {
      const why = clip(error ?? "", 200);
      tell(ctx, `not recovering, the error looks permanent (${why}). Fix it and send a prompt.`, "error");
      return;
    }
    const freeModel = model.cost.input === 0 && model.cost.output === 0;
    const hourly = !!error && (KILO_HOURLY_LIMIT.test(error) || (freeModel && KILO_BARE_RATE_LIMIT.test(error)));
    const kind = hourly ? "hourly" : "transient";
    const max = hourly ? HOURLY_MAX_RECOVERIES : maxRecoveries;
    if (attempts[kind] >= max) {
      tell(
        ctx,
        `giving up after ${max} ${hourly ? "hourly quota" : "transient error"} recoveries. Last error: ` +
          `${clip(error ?? "unknown provider error", 200)}. Send a prompt to continue.`,
        "error",
      );
      return;
    }
    cancel(ctx);

    const attempt = ++attempts[kind];
    const waitS = hourly ? HOURLY_RETRY_S : Math.min(baseWaitS * 2 ** (attempt - 1), MAX_WAIT_S);
    const mine: Pending = { ctx, timer: setTimeout(() => recover(mine, attempt, max, error, hourly), waitS * 1000) };
    pending = mine;
    try {
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `recovering at ${clock(Date.now() + waitS * 1000)}`);
    } catch {
      // see tell()
    }
    const what = error ? ` (${clip(error, 200)})` : "";
    tell(
      ctx,
      `Kilo ${hourly ? "free-model hourly limit" : "error"}${what}. Recovery ${attempt}/${max}: ` +
        `waiting ${waitS}s before resuming. Send a prompt to cancel it.`,
      "warning",
    );
  });
}
