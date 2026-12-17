import {
  compact, DEFAULT_COMPACTION_SETTINGS, findCutPoint, generateSummaryWithUsage,
  type ContextUsage, type ExtensionContext, type SessionBeforeCompactEvent, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";

const WINDOW = 131_072;
const RESERVE = 16_384;

export function shouldCheckpoint(usage: ContextUsage | undefined) {
  if (usage?.tokens == null) return false;
  return usage.tokens > Math.max(0, Math.min(usage.contextWindow ?? WINDOW, WINDOW) - RESERVE);
}

export const RESUME = "Never base any decision on memory, including this summary. " +
  "Use the summary only to locate evidence. Read AGENTS.md and the current requirements file if present. " +
  "Reopen applicable skills and relevant sources, check Git status, the diff and test evidence. " +
  "Revalidate conclusions against current sources before acting and throughout the task.";

export const CHECKPOINT = RESUME + "\nCheckpoint the active Odoo task. Preserve the original goal and user corrections, " +
  "requirements file path, base commit, branch, phase, unmet requirement IDs, changed files, commits and uncommitted work. " +
  "Keep confirmed findings and their sources, decision rationale, failed approaches and why they failed, " +
  "verification commands, results, relevant log paths, genuine blockers and the exact next action. " +
  "Identify the database, server and session-owned resources without secrets. " +
  "Drop raw tool output, redundant exploration, superseded information, transient provider errors and invented limits.";

// ctx.compact() aborts a running agent. At a tool boundary, append a compaction
// draft instead, retaining the recent assistant/tool pairs and any prior drafts.
export async function turnCheckpoint(event: TurnEndEvent, ctx: ExtensionContext) {
  if (!ctx.model || ctx.signal?.aborted || event.outcome !== "completed" ||
      !event.toolResults.length || event.entries.some(e => e.type === "compaction") || !shouldCheckpoint(ctx.getContextUsage())) return;
  const visible = event.context.contextEntries.filter(e => e.messages.length);
  const previous = visible[0]?.sourceEntry;
  const prior = previous?.type === "compaction" ? previous.summary : undefined;
  const start = prior === undefined ? 0 : 1;
  const { firstKeptEntryIndex: cut } = findCutPoint(
    visible.map(e => e.sourceEntry), start, visible.length, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  );
  if (cut <= start || !visible[cut]) return;
  const { text, usage } = await generateSummaryWithUsage(
    visible.slice(start, cut).flatMap(e => e.messages), ctx.model, RESERVE, undefined, undefined,
    ctx.signal, CHECKPOINT, prior, ctx.thinkingLevel, ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
  );
  if (ctx.signal?.aborted || !text.trim()) return;
  return { type: "compaction" as const, summary: text, usage, firstKeptEntryId: visible[cut].sourceEntry.id };
}

// Pi may reach its own threshold or recover from overflow before the next gate check.
export async function nativeCheckpoint(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
  if (!ctx.model || event.customInstructions?.includes(CHECKPOINT)) return;
  const instructions = [CHECKPOINT, event.customInstructions].filter(Boolean).join("\n");
  const result = await compact(event.preparation, ctx.model, undefined, undefined, instructions,
    event.signal, ctx.thinkingLevel, ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry));
  return { compaction: result };
}
