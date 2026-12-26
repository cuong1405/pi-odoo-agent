import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { addonRoot, git, currentWork, WORK, type Work } from "./odoo_tools/scope.ts";

const checkout = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/community/skills")));
const reviewFile = path.resolve(process.env.PI_SKILLS_DIR || path.join(os.homedir(), ".pi/agent/skills"), "odoo-review/SKILL.md");

export default function odooFlow(pi: ExtensionAPI) {
  pi.registerTool({
    name: "odoo_compact",
    label: "Compact for implementation",
    description: "Call alone after investigating an implementation request or finding defects in review. Pi compacts and continues implementation. Pass all addon paths in order.",
    parameters: Type.Object({
      addons: Type.Array(Type.String(), { minItems: 1 }),
      focus: Type.Optional(Type.String({ description: "Key findings or next steps to retain." })),
      base: Type.Optional(Type.String({ description: "Only for a user-specified Git baseline. Defaults to current HEAD." })),
    }),
    executionMode: "sequential",
    async execute(_id, { addons, base, focus }, _signal, _update, ctx) {
      const root = addonRoot(addons, checkout);
      const prior = currentWork(ctx);
      const pin = git(root, ["rev-parse", "--verify", "--end-of-options", (base || prior?.base || "HEAD") + "^{commit}"])?.trim();
      if (!pin || git(root, ["merge-base", "--is-ancestor", pin, "HEAD"]) === undefined)
        throw new Error("Choose an ancestor of HEAD.");
      if (prior && (prior.base !== pin || JSON.stringify(prior.addons) !== JSON.stringify(addons)))
        throw new Error("Keep the original baseline and addon order.");
      pi.appendEntry(WORK, { addons, base: pin, review: false });
      return { content: [{ type: "text", text: ["Implementation base " + pin, focus].filter(Boolean).join("\n") }], details: {}, terminate: true };
    },
  });

  // Manual compaction aborts a running agent. Start only once Pi has settled.
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted || ctx.hasPendingMessages()) return;
    const work = currentWork(ctx);
    if (!work) return;
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === "message");
    if (last?.type !== "message") return;
    const msg = last.message;
    const start = msg.role === "toolResult" && msg.toolName === "odoo_compact" && !msg.isError;
    if (!start && (msg.role !== "assistant" || msg.stopReason !== "stop")) return;
    if (!start && work.review) {
      pi.appendEntry(WORK, null);
      return;
    }

    const next: Work = { ...work, review: !start };
    const session = ctx.sessionManager.getSessionId();
    const resume = () => {
      if (session !== ctx.sessionManager.getSessionId() || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      let content = "Implement and verify the request. Base " + work.base + ". Addons " + work.addons.join(", ");
      if (next.review) {
        let skill: string;
        try {
          skill = readFileSync(reviewFile, "utf8");
        } catch {
          ctx.ui.notify("Cannot read " + reviewFile, "error");
          return;
        }
        content = 'Review the request and diff from ' + next.base + '. Run odoo_verify. If fixes are needed, call odoo_compact alone. Otherwise report the result.\n' +
          '<skill name="odoo-review" location="' + reviewFile + '">\n' + skill + '\n</skill>';
      }
      if (next.review) pi.appendEntry(WORK, next);
      pi.sendMessage({ customType: "odoo", content, display: false }, { triggerTurn: true });
    };
    ctx.compact({
      customInstructions: "Keep the full user request, constraints, source evidence, changes, test results and outstanding findings.",
      onComplete: resume,
      onError(error) {
        if (/^(Nothing to compact|Already compacted)/.test(error.message)) resume();
        else ctx.ui.notify(error.message, "error");
      },
    });
  });
}
