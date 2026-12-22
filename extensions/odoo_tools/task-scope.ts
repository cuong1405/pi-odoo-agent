import { parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type UserContent = string | readonly { type: string; text?: string }[];

function injected(content: UserContent) {
  const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
  return !!text && parseSkillBlock(text)?.name === "odoo-task-requirements";
}

export const STATE_ENTRY = "review-gate-state";

// Both extensions use the same branch-local snapshot, regardless of load order.
function unfinished(ctx: ExtensionContext) {
  const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === STATE_ENTRY);
  if (entry?.type !== "custom") return false;
  const saved = entry.data as { planning?: boolean; plan?: { file: string }; task?: { status: string } } | undefined;
  return saved?.planning === true || (!!saved?.plan?.file && (saved.task?.status === "open" || saved.task?.status === "reopened"));
}

interface TaskTool {
  workflow?: string;
  reset?: (ctx: ExtensionContext) => void;
  user?: (planning: boolean, ctx: ExtensionContext) => void;
}

/** Follow Pi's expanded user messages independently of which other extensions are installed. */
export function trackTask(pi: ExtensionAPI, tool: TaskTool) {
  let active = false;
  let runActive = false;
  let canContinue = false;
  let enabled = false;
  let clearSteering: (() => void) | undefined;
  const reset = (_event: unknown, ctx: ExtensionContext) => {
    clearSteering?.();
    active = runActive = enabled = canContinue = false;
    // A restored contract can continue even after a plain user message.
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "user");
    canContinue = unfinished(ctx) || (last?.type === "message" && last.message.role === "user" && injected(last.message.content));
    tool.reset?.(ctx);
  };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);

  const user = (content: UserContent, ctx: ExtensionContext) => {
    const planning = injected(content);
    active = canContinue = planning || unfinished(ctx);
    tool.user?.(planning, ctx);
  };
  pi.on("before_agent_start", (event, ctx) => {
    clearSteering?.();
    if (event.messageType === "user") user(event.prompt, ctx);
    else {
      active = canContinue && ["task-resume", "review-gate", "auto-recover"].includes(event.message.customType);
      canContinue = active;
    }
    runActive = active;
    if (!tool.workflow) return;
    const { selectedTools, sections } = event.systemPromptOptions;
    enabled = selectedTools.some(name => name.startsWith("odoo_"));
    if (active && enabled) sections.odoo_workflow = tool.workflow;
  });

  // Steering can change scope mid-run, bypassing before_agent_start. Patch only
  // those requests until Pi builds fresh prompt sections on the next run.
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role !== "user") return;
    user(message.content, ctx);
    clearSteering?.();
    const workflow = tool.workflow;
    if (!workflow || !enabled || active === runActive) return;
    clearSteering = pi.on("context_with_system", ({ messages }) => {
      const odoo_workflow = active ? "<odoo_workflow>\n" + workflow + "\n</odoo_workflow>" : null;
      messages.push({ role: "system", content: "", sections: { odoo_workflow }, timestamp: Date.now() });
    });
  });
  return { active: () => active, enabled: () => enabled };
}
