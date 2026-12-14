import os from "node:os";
import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { registerCommands } from "./odoo_tools/commands.ts";
import { trackTask } from "./odoo_tools/task-scope.ts";

const checkout = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/odoo/skills")));
const logDir = path.resolve(process.env.ODOO_LOG_DIR || path.join(path.dirname(checkout), "log"));
const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|ruby|perl|php|bash|dash|sh|ksh|zsh)$/;
const workflow = [
  "Use the dedicated Odoo tools for commands, scripts and checks. Choose inputs from requirements, Odoo guidelines and source without asking for routine answers.",
  "Use odoo_module for install or upgrade, odoo_shell for fixtures and access checks, and odoo_test for focused reruns. Use Odoo APIs for gaps.",
  "Run odoo_verify after applicable edits. For review pass database=test_<module> on each changed addon and visual=true for UI requirements. Stop odoo_server first.",
].join("\n");

// Check executable positions only. Reading a script or searching for an example is fine.
function nativeInvocation(command: string, cwd: string): boolean {
  const tokens = command.replace(/\\\n/g, "").match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|()])+|[;&|()\n]/g) ?? [];
  let executable = "";
  let module = false;
  for (const [index, token] of tokens.entries()) {
    if (/^[;&|()\n]$/.test(token)) {
      executable = "";
      module = false;
      continue;
    }
    const word = token.replace(/['"]/g, "");
    const name = path.basename(word);
    if (/^(npm|pnpm|yarn)$/.test(executable) && /^(?:lint|format)-(?:diff|all|web|staged)$/.test(word)) return true;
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
      if (/^(?:bash|dash|sh|ksh|zsh)$/.test(executable) && nativeInvocation(nested.slice(1, -1), cwd)) return true;
      if (/\bodoo-bin\b|\bodoo\.cli\.main\(/.test(nested)) return true;
      executable = "inline";
      continue;
    }
    if (word.startsWith("-")) continue;
    if (module && /^(?:odoo(?:\.|$)|pylint$|ruff$)/.test(word)) return true;
    if (/^(?:odoo-bin|odoo|odoo-bin\.py|check_addon\.py|operations\.py|scoped_lint\.py|setup_odoo_checks\.sh|setup_checks\.sh|eslint|ruff|pylint|createdb|dropdb)$/.test(name) ||
        /(?:^|\/)(?:addons\/web\/tooling|odoo\/(?:upgrade_code|cli))\//.test(word) ||
        /^(?:enable|refresh|reload|disable)\.sh$/.test(name)) return true;
    // A bare command such as git in the checkout is resolved through PATH.
    if ((executable || word.includes("/")) && resolvePath(word, cwd).startsWith(checkout + path.sep)) return true;
    executable = executable ? "program" : name;
  }
  return false;
}

function resolvePath(word: string, cwd: string) {
  return path.resolve(cwd, word.replace(/^(?:~|\$HOME|\$\{HOME\})\//, os.homedir() + "/"));
}

function nativeHint(command: string) {
  if (/--test-|\s-t\s/.test(command)) return "odoo_test";
  if (/\b(?:ruff|eslint|pylint|check_addon|scoped_lint)\b|npm run (?:lint|format)-/.test(command)) return "odoo_verify";
  if (/\b(?:enable|disable|refresh|reload|setup_odoo_checks|setup_checks)\.sh/.test(command)) return "odoo_web";
  if (/\b(?:cloc|scaffold|upgrade_code)\b/.test(command)) return "odoo_source";
  if (/\b(?:createdb|dropdb|db)\b/.test(command)) return "odoo_db";
  if (/\b(?:duplicate|neutralize|populate)\b/.test(command)) return "odoo_data";
  if (/\bi18n\b/.test(command)) return "odoo_i18n";
  if (/\bshell\b/.test(command)) return "odoo_shell";
  if (/\bmodule\b|\s(?:-[iu]|--init|--update)\b/.test(command)) return "odoo_module";
  if (/\b(?:server|start)\b|--http-port/.test(command)) return "odoo_server";
}

export default function (pi: ExtensionAPI) {
  const task = trackTask(pi, { workflow });
  registerCommands(pi, task.active, checkout, logDir);

  pi.on("tool_call", (event, ctx) => {
    if (!task.active() || !task.enabled() || !isToolCallEventType("bash", event)) return;
    if (!nativeInvocation(event.input.command, ctx.cwd)) return;
    const tool = nativeHint(event.input.command);
    return {
      block: true,
      reason: tool ? "Use " + tool + " for this operation." : "Use the dedicated Odoo tool schemas. Read the checkout for implementation details.",
    };
  });
}
