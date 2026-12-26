import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Older assignments remain in saved sessions after an extension upgrade.
// Only translate Pi's own assignment footer, never file data or user prompts.
const handoff = /(?:Reply with one line:|Use tools until verified or blocked\. Final answer only: choose one status\.)\nHandoff: <outcome \+ evidence, max (\d+) characters>\nBlocked: <unresolved check and cause>$/;

const retry = "Identical failed call. Diagnose the error. Fix the cause before retrying.";

export default function geminiWeb(pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (ctx.model?.provider !== "gemini-web" ||
        !(event.toolName.startsWith("odoo_") || event.toolName === "bash")) return;

    // Reads leave the failed operation in place. A fix or new user turn clears it.
    const branch = ctx.sessionManager.getBranch();
    let failedId: string | undefined;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== "message") continue;
      const msg = entry.message;
      if (msg.role === "user") return;
      if (failedId && msg.role === "assistant") {
        for (const part of msg.content) {
          if (part.type !== "toolCall" || part.id !== failedId) continue;
          if (part.name === event.toolName && isDeepStrictEqual(part.arguments, event.input)) {
            return { block: true, reason: retry };
          }
          return;
        }
      }
      if (failedId || msg.role !== "toolResult" || ["read", "ls", "grep", "find"].includes(msg.toolName)) continue;
      if (!msg.isError) return;
      // A denial from this or the previous gate never executed.
      const first = msg.content[0];
      if (first?.type === "text" && (first.text === retry || first.text.startsWith("STOP. Diagnose failure first."))) continue;
      if (msg.toolName !== event.toolName) return;
      failedId = msg.toolCallId;
    }
  });

  // The gateway renders the actual function schemas. Drop only Pi's duplicate
  // generated list. Keep rules, project instructions and tool declarations.
  pi.on("context_with_system", ({ messages }, ctx) => {
    if (ctx.model?.provider !== "gemini-web") return;
    return { messages: messages.map(message => {
      if (message.role !== "system" || !message.sections) return message;
      const sections = { ...message.sections };
      if (sections.preamble === "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.") {
        sections.preamble = "You are Gemini Web behind a gateway. Pi runs separately on the VPS. Only Pi can access the workspace and execute declared tools.";
      }
      if (sections.tools?.endsWith("Additional tools may be available.")) delete sections.tools;
      if (sections.docs?.startsWith("Pi documentation (read only when")) delete sections.docs;
      if (sections.rules) sections.rules = sections.rules.replace(
        "Use bash for file operations like ls, rg, find",
        "Use bash for ls, rg and fd. Use read for file contents.",
      );
      return { ...message, sections };
    }) };
  });

  pi.on("context", ({ messages }, ctx) => {
    if (ctx.model?.provider !== "gemini-web") return;
    // Preserve the original session. Discard obsolete assignment context only
    // when the host revision command has issued a replacement.
    const start = messages.findLastIndex(message => message.role === "custom" &&
      message.customType === "task-resume" && typeof message.content === "string" &&
      message.content.startsWith("Revised contract. Discard prior assignments.\n"));
    return { messages: messages.slice(Math.max(start, 0)).filter(message => {
      if (message.role === "custom" && message.customType === "auto-recover") {
        return false;
      }
      return message.role !== "assistant" || message.stopReason !== "error";
    }).map(message => {
      if (message.role !== "custom" || message.customType !== "task-resume" ||
          typeof message.content !== "string" || !handoff.test(message.content)) return message;
      return { ...message, content: message.content.replace(handoff, [
        "Send JSON calls through the gateway. Pi executes on the VPS. NEVER block on lack of direct access.",
        '{"answer":"Handoff: <outcome + evidence, max $1 characters>"}',
        '{"answer":"Blocked: <unresolved check and cause>"}',
        "Choose one final answer. Replace placeholders. Cite failed tools and exact errors.",
      ].join("\n")) };
    }) };
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (ctx.model?.provider !== "gemini-web" || !payload || typeof payload !== "object") return;
    const manager = ctx.sessionManager;
    const boundary = manager.getBranch().findLast(entry => entry.type === "compaction");
    const key = createHash("sha256")
      .update(JSON.stringify([manager.getSessionId(), boundary?.id, ctx.model.id]))
      .digest("hex");
    return { ...payload, prompt_cache_key: "pi:" + key };
  });
}
