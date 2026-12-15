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
  "Use odoo_module for install or upgrade, odoo_shell with code for full ORM workflows, and odoo_test for focused reruns. Use odoo_lifecycle for disposable removal and standalone tests.",
  "Run odoo_verify after applicable edits. For review pass database=test_<module> on the target addon and visual=true for UI requirements. Stop odoo_server first.",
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
    if (/^(?:odoo-bin|odoo|odoo-bin\.py|odoo-mailgate\.py|check_addon\.py|operations\.py|scoped_lint\.py|test_module_operations\.py|plot_distributions\.py|setup_odoo_checks\.sh|setup_checks\.sh|eslint|ruff|pylint|createdb|dropdb)$/.test(name) ||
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
  if (/\bhelp\b|--help\b|\s-h\b/.test(command)) return;
  if (/\btest_module_operations\b|\bmodule\s+(?:force-demo|uninstall)\b/.test(command) &&
      !/\s(?:-n|--dry-run)\b/.test(command)) return "odoo_lifecycle";
  if (/\bodoo-mailgate\.py\b/.test(command)) return "odoo_mailgate";
  if (/\b(?:lint|format)-(?:all|diff|staged)\b|tooling\/hooks\/pre-commit\b/.test(command)) return "odoo_js";
  if (/\b(?:deploy|obfuscate|genproxytoken)\b|\bdb\s+(?:duplicate|rename)\b|\b(?:disable\.sh|lint-web)\b/.test(command)) return;
  if (/--test-|\s-t\s/.test(command)) return "odoo_test";
  if (/\b(?:ruff|eslint|pylint|check_addon|scoped_lint)\b/.test(command)) return "odoo_verify";
  if (/\b(?:enable|refresh|reload|setup_odoo_checks|setup_checks)\.sh/.test(command)) return "odoo_web";
  if (/\bplot_distributions\.py\b/.test(command)) return "odoo_plot_distributions";
  const source = command.match(/\b(cloc|scaffold|upgrade_code)\b/);
  if (source) return "odoo_" + source[1];
  if (/\b(?:createdb|dropdb|db)\b/.test(command)) return "odoo_db";
  const data = command.match(/\b(duplicate|neutralize|populate)\b/);
  if (data) return "odoo_" + data[1];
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
      reason: tool ? "Use " + tool + " for this operation." : "No matching single-addon operation. Use the tool descriptions or inspect the checkout with read.",
    };
  });
}
