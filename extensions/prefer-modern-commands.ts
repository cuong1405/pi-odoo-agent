import { statSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Only rewrite standalone searches with literal arguments. Leave pipelines,
// redirects, regular expressions and shell expansions for the agent to revise.
function translate(command: string, cwd: string) {
  if (command.includes("\n")) return;
  const lines = /^grep\s+(-n\s+)?(-F\s+)?('[\w .:/-]+'|"[\w .:/-]+"|[\w:/]+)\s+([\w./-]+)$/.exec(command);
  if (lines) {
    const [, numbered, fixed, pattern, file] = lines;
    if (/^['"]-/.test(pattern) || file.startsWith("-")) return;
    if (!fixed && pattern.includes(".")) return;
    if (!statSync(path.resolve(cwd, file), { throwIfNoEntry: false })?.isFile()) return;
    return `rg --no-config --color never -F ${numbered ? "-n " : ""}-- ${pattern} ${file}`;
  }
  const files = /^find\s+([\w./-]+)\s+-type\s+f(?:\s+-name\s+('[\w.*?-]+'|"[\w.*?-]+"|[\w.-]+))?$/.exec(command);
  if (files) {
    const [, root, glob] = files;
    if (root.startsWith("-") || path.resolve(cwd, root) === "/" || glob?.includes("**")) return;
    if (!statSync(path.resolve(cwd, root), { throwIfNoEntry: false })?.isDirectory()) return;
    return `fd --hidden --no-ignore --case-sensitive --color never --type f --glob -- ${glob ?? "'*'"} ${root}`;
  }
}

// Recognize commands, including those in pipelines and shell wrappers.
// Quoted search terms, file names and comments are ordinary arguments.
function searches(command: string, found = new Set<string>()) {
  const tokens = command.match(/#[^\n]*|(?:'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|\\.|[^\s'"`\\;&|()])+|[;&|()\n]/g) ?? [];
  let executable = "";
  for (const token of tokens) {
    if (/^[;&|()\n]$/.test(token)) {
      executable = "";
      continue;
    }
    if (token.startsWith("#")) continue;
    if (!token.startsWith("'")) {
      for (const match of token.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) {
        searches(match[1] ?? match[2], found);
      }
    }
    const word = token.replace(/['"\\]/g, "");
    const name = path.basename(word);
    if (executable) {
      if (/^(?:bash|sh|dash|zsh|ksh)$/.test(executable) && /^-[a-z]*c$/.test(word)) executable = "<shell script>";
      else if (executable === "<shell script>") {
        searches(token.replace(/^(['"])(.*)\1$/s, "$2"), found);
        executable = "done";
      }
      continue;
    }
    if (/^(?:\w+=|-|\d+(?:\.\d+)?[smh]?$|\d*[<>])/.test(word)) continue;
    if (/^(?:if|then|else|elif|while|until|do|!|\{|env|command|exec|time|timeout|nice|sudo|xargs)$/.test(name)) continue;
    if (name === "grep" || name === "find") found.add(name);
    executable = name;
  }
  return found;
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
    const command = event.input.command.trim().replace(/\\\n/g, "");
    if (!/grep|find/.test(command)) return;
    const replacement = translate(command, ctx.cwd);
    if (replacement) {
      event.input.command = replacement;
      return;
    }
    const found = searches(command);
    if (!found.size) return;
    const reason = [...found].map(name => name === "grep" ? "Use rg instead of grep." : "Use fd instead of find.");
    return { block: true, reason: reason.join(" ") + " Adjust the options and retry the Bash call." };
  });
}
