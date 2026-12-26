import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Older assignments remain in saved sessions after an extension upgrade.
// Only translate Pi's own assignment footer, never file data or user prompts.
const handoff = /(?:Reply with one line:|Use tools until verified or blocked\. Final answer only: choose one status\.)\nHandoff: <outcome \+ evidence, max (\d+) characters>\nBlocked: <unresolved check and cause>$/;

const community = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/community/skills")));
const verification = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"), "odoo-verification/SKILL.md");
const skills = path.dirname(path.dirname(verification));
const stop = "STOP. Diagnose failure first.";
const failure = /(?:^|\n)(?:.*?\b(?:ERROR|CRITICAL|FATAL|FAIL)(?::|\s)|Traceback \(most recent call last\)|\w+(?:Error|Exception):|.*\b[1-9]\d* (?:failed|error\(s\))\b|Command exited with code [1-9])/m;

// Reconstruct from Pi's branch so reload, compaction and resume cannot erase a failure.
function diagnosis(ctx: ExtensionContext) {
  const calls = new Map<string, Record<string, unknown>>();
  let pending = false, skill = false, guideline = false, source = false;
  let frame: { file: string; line: number } | undefined;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (msg.role === "assistant") {
      for (const part of msg.content) if (part.type === "toolCall") calls.set(part.id, part.arguments);
      continue;
    }
    if (msg.role !== "toolResult") continue;
    const args = calls.get(msg.toolCallId);
    const file = msg.toolName === "read" && typeof args?.path === "string"
      ? path.resolve(ctx.cwd, args.path.replace(/^~\//, os.homedir() + "/")) : "";
    const log = /\.log(?:\.\d+)?$/.test(file) || file.includes("/log/");
    if (!log && file && pending && !msg.isError) {
      if (file === verification) skill = true;
      if (file.startsWith(skills + "/") && /^odoo-(?:web-)?guidelines\/.+\.md$/.test(path.relative(skills, file))) guideline = true;
      const start = Number(args?.offset ?? 1);
      const lines = msg.content.filter(p => p.type === "text").map(p => p.text).join("\n").split("\n").length;
      if (frame ? file === frame.file && start <= frame.line && start + lines > frame.line
        : file.startsWith(community + "/") && /\.(py|js|xml|ts|scss|css)$/.test(file)) source = true;
      if (skill && guideline && source) { pending = false; frame = undefined; }
      continue;
    }
    if (!log && !msg.toolName.startsWith("odoo_") && msg.toolName !== "bash") continue;
    const text = msg.content.filter(p => p.type === "text").map(p => p.text).join("\n");
    if (text.startsWith(stop) || (!msg.isError && !failure.test(text))) continue;
    pending = true;
    skill = guideline = source = false;
    for (const match of text.matchAll(/File "([^"]+)", line (\d+)/g)) {
      const file = path.resolve(match[1]);
      if (file.startsWith(community + "/") && file.endsWith(".py") && !file.includes("/odoo/cli/") && existsSync(file)) {
        frame = { file, line: Number(match[2]) };
      }
    }
  }
  if (!pending) return;
  const need = [!skill && verification, !guideline && "matching odoo-guidelines or odoo-web-guidelines section", !source && (frame ? frame.file + " line " + frame.line : "the failing API in " + community)].filter(Boolean);
  return stop + " Use read on " + need.join(" AND ") + ". Trace the error. Check applicable guidelines. Fix cause. NEVER guess.";
}

export default function geminiWeb(pi: ExtensionAPI) {
  pi.on("tool_result", (event, ctx) => {
    if (ctx.model?.provider !== "gemini-web") return;
    const file = event.toolName === "read" ? String(event.input.path) : "";
    if (!event.toolName.startsWith("odoo_") && event.toolName !== "bash" &&
        !/\.log(?:\.\d+)?$|(?:^|\/)log\//.test(file)) return;
    const text = event.content.filter(p => p.type === "text").map(p => p.text).join("\n");
    if (text.startsWith(stop) || (!event.isError && !failure.test(text))) return;
    return { content: [...event.content, { type: "text" as const,
      text: stop + " Read log, odoo-verification, matching guidelines and failing Community source. NEVER guess or retry blind." }] };
  });

  pi.on("tool_call", (event, ctx) => {
    if (ctx.model?.provider !== "gemini-web" || ["read", "ls", "grep", "find"].includes(event.toolName)) return;
    if (event.toolName === "odoo_server" && (event.input as { action?: string }).action === "stop") return;
    if (event.toolName === "bash") {
      const command = String(event.input.command).trim();
      if (/^(?:rg|fd|ls|pwd|git (?:status|diff|show|log))(?:\s|$)/.test(command) &&
          !/[;&|`$<>\n]/.test(command) && !/(?:--exec|-x|-X|--pre|--output)\b/.test(command)) return;
    }
    const reason = diagnosis(ctx);
    if (reason) return { block: true, reason };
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
