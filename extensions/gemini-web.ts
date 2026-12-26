import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function geminiWeb(pi: ExtensionAPI) {
  pi.on("context", ({ messages }, ctx) => {
    if (ctx.model?.provider !== "gemini-web") return;
    return { messages: messages.filter((message, index) => {
      if (message.role === "custom" && message.customType === "auto-recover") {
        return index === messages.length - 1;
      }
      return message.role !== "assistant" || message.stopReason !== "error";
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
