import os from "node:os";
import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { registerCommands } from "./odoo_tools/commands.ts";
import { trackTask } from "./odoo_tools/task-scope.ts";

const checkout = path.dirname(path.resolve(process.env.ODOO_SKILLS_DIR || path.join(os.homedir(), "src/odoo/community/skills")));
const logDir = path.resolve(process.env.ODOO_LOG_DIR || path.join(path.dirname(checkout), "log"));
const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|ruby|perl|php|bash|dash|sh|ksh|zsh)$/;
const workflow = [
  "Call Odoo tools with addons, an array of absolute module directory paths.",
  "For tools with an action, pass only the selected action's options in args. Omit args or use [] when the action needs no options.",
  "Use odoo_module for install or upgrade, odoo_shell for full ORM workflows and odoo_test for focused reruns.",
  "Use odoo_source action=check-diff after edits. Only after the gate requests review, follow odoo-review, fix findings, then run odoo_verify with database=test_<module>, all task addons in contract order and visual=true for UI requirements. Stop odoo_server first.",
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
    if (/^(?:odoo-bin|odoo|odoo-bin\.py|odoo-mailgate\.py|check_addon\.py|operations\.py|scoped_lint\.py|test_module_operations\.py|plot_distributions\.py|setup_odoo(?:_checks)?\.sh|setup_checks\.sh|eslint|ruff|pylint|createdb|dropdb)$/.test(name) ||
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
  if (/(?:^|\s)(?:--help|--version|-h)\b/.test(command)) return;
  // Match the command position. An addon, blueprint or filename can itself be named "populate" or "db".
  const cli = command.match(/(?:^|[\s/'"])(?:odoo-bin(?:\.py)?|odoo)(?=$|[\s'";|&])['"]?(?:\s+--addons-path=\S+)?(?:\s+(\w+))?/);
  if (cli) {
    const name = cli[1] ?? "server";
    if (name === "db" && /\bdb\s+(?:duplicate|rename)\b/.test(command)) return;
    if (["db", "i18n", "module", "shell", "populate"].includes(name)) return "odoo_" + name;
    if (name === "neutralize") return "odoo_db with action neutralize";
    if (name === "duplicate") return "odoo_populate with action duplicate";
    if (["cloc", "scaffold", "upgrade_code"].includes(name)) return "odoo_source with action " + name;
    if (name !== "server" && name !== "start") return;
    if (/--test-|\s-t/.test(command)) return "odoo_test";
    if (/\s(?:-[iu]|--init\b|--update\b|--reinit\b)/.test(command)) return "odoo_module";
    return "odoo_server";
  }
  if (/\btest_module_operations\b/.test(command)) return "odoo_test with mode standalone and lifecycle helpers in addon tests";
  if (/\bodoo-mailgate\.py\b/.test(command)) return "odoo_test with MailCase or mail.thread.message_process in addon tests";
  if (/\b(?:lint|format)-(?:all|diff|staged)\b|tooling\/hooks\/pre-commit\b/.test(command)) return "odoo_source";
  if (/\bruff\s+format\b/.test(command)) return;
  if (/\b(?:ruff|pylint)\b/.test(command)) return "odoo_source with action python-lint-diff or python-lint-all";
  if (/\b(?:eslint|check_addon|scoped_lint)\b/.test(command)) return "odoo_source with action check-diff";
  if (/\bupgrade_code\.py\b/.test(command)) return "odoo_source with action upgrade_code";
  if (/\b(?:createdb|dropdb)\b/.test(command)) return "odoo_db";
}

export default function (pi: ExtensionAPI) {
  const task = trackTask(pi, { workflow });
  registerCommands(pi, task.active, checkout, logDir);

  pi.on("tool_call", (event, ctx) => {
    if (!task.active() || !task.enabled() || !isToolCallEventType("bash", event)) return;
    if (!nativeInvocation(event.input.command, ctx.cwd)) return;
    if (/\b(?:enable|refresh|reload|setup_odoo(?:_checks)?|setup_checks)\.sh\b/.test(event.input.command)) {
      return { block: true, reason: "Verification setup runs outside Pi. See the README prerequisites for bash tools/setup_odoo.sh." };
    }
    const tool = nativeHint(event.input.command);
    return {
      block: true,
      reason: tool ? "Use " + tool + " for this operation." : "No matching addon operation. Use the tool descriptions or inspect the checkout with read.",
    };
  });
}
