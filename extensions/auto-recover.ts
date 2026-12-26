/**
 * Resume Kilo and Z.ai Free sessions after Pi's own retry loop settles. Kilo's signed-in free-model
 * allowance uses an hourly account window. The rejection provides no reset time.
 * Check every ten minutes for up to seventy minutes.
 *
 * Z.ai overloads and other transient errors keep the shorter backoff.
 * Resume with a custom message so require-review-gate keeps its current review stage.
 *
 * This extension uses the official Kilo Pi provider. PI_AUTO_RECOVER_MAX and
 * PI_AUTO_RECOVER_COOLDOWN_S tune the shorter backoff.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "auto-recover";
const STATUS_KEY = "auto-recover";
const KILO_PROVIDER = "kilo";
const ZAI_PROVIDER = "zai-free";
const ZAI_MODELS = new Set(["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"]);

function retryableZaiError(error: string): boolean {
  // Z.ai also returns HTTP 429 for billing failures. Prefer its specific code.
  const code = error.match(/["']?code["']?\s*:\s*["']?(\d{4})\b/i)?.[1];
  if (code) return code === "1302" || code === "1305";
  return /\b(?:408|429|500|502|503|504|ETIMEDOUT|ECONNRESET|EAI_AGAIN)\b|temporarily overloaded|rate limit reached|timed? ?out|fetch failed|connection error/i.test(error);
}

const KILO_INSTALL = "pi install git:github.com/Kilo-Org/kilo-pi-provider";
const HOURLY_RETRY_S = 600;
const HOURLY_MAX_RECOVERIES = 7;
const MAX_WAIT_S = 600;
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
  provider: string;
  modelId: string;
  label: string;
}

export default function (pi: ExtensionAPI) {
  const enabled = !/^(?:0|false|off|no)$/i.test((process.env.PI_AUTO_RECOVER ?? "").trim());
  const maxRecoveries = Math.floor(envNumber("PI_AUTO_RECOVER_MAX", 3, 1));
  const baseWaitS = envNumber("PI_AUTO_RECOVER_COOLDOWN_S", 60, 0);
  if (!enabled) return;

  let pending: Pending | undefined; // the recovery waiting for its timer
  const attempts = { hourly: 0, transient: 0 };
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
    cancel(ctx);
    resetAttempts();
    settleOutcome = undefined;
    lastProvider = undefined;
    lastError = undefined;
  };

  const nudge = (label: string, attempt: number, max: number, error: string | undefined) =>
    `Auto-recover: ${label} retries exhausted${error ? ` (${clip(error, 200)})` : ""} ` +
    `(recovery ${attempt} of ${max}). Check active contract. Run git status. ` +
    `Resume unfinished work. Stop if complete.`;

  const recover = (mine: Pending, attempt: number, max: number, error: string | undefined) => {
    if (pending !== mine) return;
    pending = undefined;
    const ctx = mine.ctx;
    clearStatus(ctx);
    try {
      if (ctx.model?.provider !== mine.provider || ctx.model.id !== mine.modelId || !ctx.isIdle()) return;
    } catch {
      return; // the context belongs to a replaced session
    }
    try {
      pi.sendMessage(
        {
          customType: CUSTOM_TYPE,
          content: nudge(mine.label, attempt, max, error),
          display: true,
          details: { attempt, max, error: error ? clip(error, 500) : undefined },
        },
        { triggerTurn: true },
      );
    } catch (failure) {
      tell(ctx, `could not resume the session (${(failure as Error)?.message ?? failure})`, "error");
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    reset(ctx);
    if (ctx.model?.provider !== ZAI_PROVIDER && !ctx.modelRegistry.getProvider(KILO_PROVIDER)) {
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
      if (message.stopReason !== "aborted" && [KILO_PROVIDER, ZAI_PROVIDER].includes(message.provider)) resetAttempts();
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
    if (!model || (provider && provider !== model.provider)) return;
    const kilo = model.provider === KILO_PROVIDER;
    if (!kilo && (model.provider !== ZAI_PROVIDER || !ZAI_MODELS.has(model.id))) return;
    const label = kilo ? "Kilo" : "Z.ai Free";
    // No outcome means the run ended without reaching the boundary (a thrown error): fall back
    // to the last assistant message.
    const failed = outcome === "error" || (outcome === undefined && error !== undefined);
    if (!failed) return;
    if (ctx.mode === "print" || ctx.mode === "json") return; // nothing would wait for the timer

    if (kilo && error && KILO_ANONYMOUS_LIMIT.test(error)) {
      tell(ctx, "Kilo's signed-out quota is exhausted. Run /login kilo or wait for the reset, then send a prompt.", "warning");
      return;
    }
    if (looksPermanent(error)) {
      const why = clip(error ?? "", 200);
      tell(ctx, `not recovering, the error looks permanent (${why}). Fix it and send a prompt.`, "error");
      return;
    }
    if (!kilo && !retryableZaiError(error ?? "")) return;
    const freeModel = kilo && model.cost.input === 0 && model.cost.output === 0;
    const hourly = kilo && !!error && (KILO_HOURLY_LIMIT.test(error) || (freeModel && KILO_BARE_RATE_LIMIT.test(error)));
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
    const mine: Pending = {
      ctx, provider: model.provider, modelId: model.id, label,
      timer: setTimeout(() => recover(mine, attempt, max, error), waitS * 1000),
    };
    pending = mine;
    try {
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `recovering at ${clock(Date.now() + waitS * 1000)}`);
    } catch {
      // see tell()
    }
    const what = error ? ` (${clip(error, 200)})` : "";
    tell(
      ctx,
      `${label} ${hourly ? "free-model hourly limit" : "error"}${what}. Recovery ${attempt}/${max}: ` +
        `waiting ${waitS}s before resuming. Send a prompt to cancel it.`,
      "warning",
    );
  });
}
