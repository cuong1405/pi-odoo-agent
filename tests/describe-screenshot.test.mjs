import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { typebox } from "./task-scope.mjs";

test("Gemini Auto receives one isolated screenshot and must return a verdict", async t => {
    const source = stripTypeScriptTypes(readFileSync(new URL("../extensions/describe-screenshot.ts", import.meta.url), "utf8"))
        .replace('"typebox"', JSON.stringify(typebox));
    const extension = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    let tool;
    extension.default({ registerTool(value) { tool = value; } });
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-vision-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(path.join(cwd, "fixture.png"), "fixture");
    let text = "## Answer\nYES - form visible";
    const modelRegistry = {
        find: (provider, id) => ({ provider, id, input: ["text"] }),
        hasConfiguredAuth: () => true,
        async complete(model, context) {
            assert.equal(model.provider + "/" + model.id, "gemini-web/gemini-auto");
            assert.equal(context.messages.length, 2);
            assert.equal(context.messages[1].content[0].type, "image");
            return { stopReason: "stop", content: [{ type: "text", text }] };
        },
    };
    const run = () => tool.execute("test", { path: "fixture.png", question: "Is the form visible?" },
        undefined, undefined, { cwd, modelRegistry });
    assert.match(readFileSync((await run()).details.savedTo, "utf8"), /YES/);
    text = "I cannot see anything.";
    await assert.rejects(run(), /Missing Gemini/);
});
