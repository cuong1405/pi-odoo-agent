import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname } from "node:path";

function url(source) {
    return '"data:text/javascript;base64,' + Buffer.from(source).toString("base64") + '"';
}

const git = url(stripTypeScriptTypes(readFileSync(new URL("../extensions/odoo_tools/scope.ts", import.meta.url), "utf8")));
// Resolve from the installed Pi binary just as the extension loader does. A
// TypeBox stub would skip Pi's input coercion and schema conversion.
const pi = realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
export const [ai, agent, typebox] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
    'console.log(JSON.stringify(["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"].map(id => import.meta.resolve(id))))',
], { cwd: dirname(pi), encoding: "utf8" }));
export const { validateToolArguments } = await import(ai);
const commandsUrl = new URL("../extensions/odoo_tools/commands.ts", import.meta.url);
const commands = url(stripTypeScriptTypes(readFileSync(commandsUrl, "utf8"))
    .replace('"./scope.ts"', git)
    .replaceAll("import.meta.url", JSON.stringify(commandsUrl.href))
    .replace('"@earendil-works/pi-ai"', JSON.stringify(ai))
    .replace('"typebox"', JSON.stringify(typebox)));
export const { operationInput } = await import(JSON.parse(commands));

export const flowSource = stripTypeScriptTypes(readFileSync(new URL("../extensions/odoo-flow.ts", import.meta.url), "utf8"))
    .replace('"./odoo_tools/scope.ts"', git).replace('"typebox"', JSON.stringify(typebox));

export const toolsSource = stripTypeScriptTypes(readFileSync(new URL("../extensions/odoo-tools.ts", import.meta.url), "utf8"))
    .replace('"./odoo_tools/commands.ts"', commands)
    .replace(/^import .* from "@earendil-works\/pi-coding-agent";/m,
        "const isToolCallEventType = (name, event) => event.toolName === name;");
