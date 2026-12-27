import os from "node:os";
import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { registerCommands } from "./odoo_tools/commands.ts";
import { trackTask } from "./odoo_tools/task-scope.ts";

const checkout = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/community/skills")));
const logDir = path.resolve(process.env.ODOO_LOG_DIR || path.join(path.dirname(checkout), "log"));
const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|ruby|perl|php|bash|dash|sh|ksh|zsh)$/;
const workflow = [
  "Pass absolute addon directories in addons.",
  "For custom addons ignore upstream stable policy and sibling-branch checks, including on released versions.",
  "Use Pi read for the matching sections in the addon and web guideline tables. Complete any ranges requested by the guideline check.",
  "Only selected options in args. Omit empty args.",
  "Per requirement, verify the affected behavior with focused unit or integration tests. UI requires odoo-browser-tests.",
].join("\n");

const separator = /^[;&|()\n]$/;

function odooCliTool(tokens: string[], start: number) {
  const args: string[] = [];
  for (let i = start; i < tokens.length && !separator.test(tokens[i]); i++) {
    args.push(tokens[i].replace(/['"]/g, ""));
  }
  if (args.some(arg => ["--help", "--version", "-h"].includes(arg))) return "unknown";
  if (args[0]?.startsWith("--addons-path=")) args.shift();
  const name = args[0]?.match(/^\w+/)?.[0] ?? "server";
  if (name === "db" && ["duplicate", "rename"].includes(args[1])) return "unknown";
  if (["db", "i18n", "module", "shell", "populate"].includes(name)) return "odoo_" + name;
  if (name === "neutralize") return "odoo_db";
  if (name === "duplicate") return "odoo_populate";
  if (["cloc", "scaffold", "upgrade_code"].includes(name)) return "odoo_source";
  if (name !== "server" && name !== "start") return "unknown";
  if (args.some(arg => /^(?:--test-|-t)/.test(arg))) return "odoo_test";
  if (args.some(arg => /^(?:-[iu]|--init\b|--update\b|--reinit\b)/.test(arg))) return "odoo_module";
  return "odoo_server";
}

// Check executable positions only. Reading a script or searching for an example is fine.
function nativeInvocation(command: string, cwd: string): string | undefined {
  const tokens = command.replace(/\\\n/g, "").match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|()])+|[;&|()\n]/g) ?? [];
  let executable = "";
  let module = false;
  for (const [index, token] of tokens.entries()) {
    if (separator.test(token)) {
      executable = "";
      module = false;
      continue;
    }
    const word = token.replace(/['"]/g, "");
    const name = path.basename(word);
    if (/^(npm|pnpm|yarn)$/.test(executable) && /^(?:lint|format)-(?:diff|all|web|staged)$/.test(word)) return "odoo_source";
    if (executable === "cd" && !word.startsWith("-")) {
      cwd = resolvePath(word, cwd);
      executable = "program";
    }
    if (executable && !interpreter.test(executable)) continue;
    if (!executable && (/^\w+=/.test(word) || /^(env|exec|command|time|timeout|nice|nohup|sudo|uv|run|source|\.|if|then|do|!)$/.test(name) ||
        /^\d+(\.\d+)?[smh]?$/.test(word))) continue;
    if (word === "-m") { module = true; continue; }
    if (executable && /^-[a-z]*c$/.test(word)) {
      const nested = tokens[index + 1] ?? "";
      if (/^(?:bash|dash|sh|ksh|zsh)$/.test(executable)) {
        const tool = nativeInvocation(nested.replace(/^(['"])(.*)\1$/s, "$2"), cwd);
        if (tool) return tool;
      }
      if (/\bodoo-bin\b|\bodoo\.cli\.main\(/.test(nested)) return "unknown";
      executable = "inline";
      continue;
    }
    if (word.startsWith("-")) continue;
    if (/^(?:odoo-bin|odoo|odoo-bin\.py)$/.test(name)) return odooCliTool(tokens, index + 1);
    if (module && word.startsWith("odoo.")) return "unknown";
    if (/^(?:enable|refresh|reload|setup_odoo(?:_checks)?|setup_checks)\.sh$/.test(name)) return "setup";
    if (/^(?:ruff|pylint|eslint|check_addon\.py|scoped_lint\.py)$/.test(name) ||
        /(?:^|\/)addons\/web\/tooling\/hooks\/pre-commit$/.test(word)) return "odoo_source";
    if (/^(?:createdb|dropdb)$/.test(name)) return "odoo_db";
    if (/^(?:test_module_operations|odoo-mailgate)\.py$/.test(name)) return "odoo_test";
    // A bare command such as git in the checkout is resolved through PATH.
    if (/^(?:operations\.py|plot_distributions\.py|disable\.sh)$/.test(name) ||
        /(?:^|\/)(?:addons\/web\/tooling|odoo\/(?:upgrade_code|cli))\//.test(word) ||
        ((executable || word.includes("/")) && resolvePath(word, cwd).startsWith(checkout + path.sep))) {
      return name === "upgrade_code.py" ? "odoo_source" : "unknown";
    }
    executable = executable ? "program" : name;
  }
}

function resolvePath(word: string, cwd: string) {
  return path.resolve(cwd, word.replace(/^(?:~|\$HOME|\$\{HOME\})\//, os.homedir() + "/"));
}

export default function (pi: ExtensionAPI) {
  const task = trackTask(pi, { workflow });
  registerCommands(pi, task.active, checkout, logDir);

  pi.on("tool_call", (event, ctx) => {
    if (!task.active() || !task.enabled() || !isToolCallEventType("bash", event)) return;
    const tool = nativeInvocation(event.input.command, ctx.cwd);
    if (!tool) return;
    if (tool === "setup") {
      return { block: true, reason: "Run bash tools/setup_odoo.sh on host, outside Pi." };
    }
    return {
      block: true,
      reason: tool !== "unknown" ? "Use " + tool + " for this operation." : "No matching addon operation. Inspect source with read.",
    };
  });
}
