import { parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type UserContent = string | readonly { type: string; text?: string }[];

function injected(content: UserContent) {
  const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
  return !!text && parseSkillBlock(text)?.name === "odoo-task-requirements";
}

interface TaskTool {
  name: string;
  promptGuidelines: string[];
  reset?: (ctx: ExtensionContext) => void;
  user?: (active: boolean, ctx: ExtensionContext) => void;
  section?: (ctx: ExtensionContext) => Promise<string>;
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
    // A branch can resume a harness turn. History alone never starts one.
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "user");
    if (last?.type === "message" && last.message.role === "user") canContinue = injected(last.message.content);
    tool.reset?.(ctx);
  };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);

  const user = (content: UserContent, ctx: ExtensionContext) => {
    active = canContinue = injected(content);
    tool.user?.(active, ctx);
  };
  pi.on("before_agent_start", async (event, ctx) => {
    clearSteering?.();
    if (event.messageType === "user") user(event.prompt, ctx);
    else {
      active = canContinue && ["review-gate", "auto-recover"].includes(event.message.customType);
      canContinue = active;
    }
    runActive = active;
    const { selectedTools, toolGuidelines, sections } = event.systemPromptOptions;
    enabled = selectedTools.includes(tool.name);
    if (!active || !enabled) return;
    toolGuidelines[tool.name] = tool.promptGuidelines;
    if (tool.section) sections[tool.name] = await tool.section(ctx);
  });

  // Steering can change scope mid-run, bypassing before_agent_start. Patch only
  // those requests until Pi builds fresh prompt sections on the next run.
  pi.on("message_start", async ({ message }, ctx) => {
    if (message.role !== "user") return;
    user(message.content, ctx);
    clearSteering?.();
    if (!enabled || active === runActive) return;
    const bullets = tool.promptGuidelines.map(rule => "- " + rule);
    const extra = active && tool.section ? await tool.section(ctx) : "";
    clearSteering = pi.on("context_with_system", ({ messages }) => {
      const sections: Record<string, string | null> = {};
      if (active) {
        sections[tool.name] = ["<" + tool.name + ">", ...bullets, extra, "</" + tool.name + ">"].join("\n");
      } else {
        if (tool.section) sections[tool.name] = null;
        const last = messages.findLast(m => m.role === "system" && m.sections?.rules);
        if (last?.role === "system" && last.sections?.rules) {
          sections.rules = last.sections.rules.split("\n").filter(line => !bullets.includes(line)).join("\n");
        }
      }
      messages.push({ role: "system", content: "", sections, timestamp: Date.now() });
    });
  });
  return { active: () => active, enabled: () => enabled };
}
