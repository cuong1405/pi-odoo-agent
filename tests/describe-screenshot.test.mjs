import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ai, typebox } from "./task-scope.mjs";

for (const [name, map, expected, reject] of [
    ["none accepted", undefined, "none"],
    ["registry disables off", { off: null }, "minimal"],
    ["registry requires low", { off: null, minimal: null }, "low"],
    ["unsupported effort is not retried", undefined, "none", true],
]) test("Nemotron 503 falls back with lowest reasoning effort: " + name, async t => {
    const source = stripTypeScriptTypes(readFileSync(new URL("../extensions/describe-screenshot.ts", import.meta.url), "utf8"))
        .replace('"@earendil-works/pi-ai"', JSON.stringify(ai))
        .replace('"typebox"', JSON.stringify(typebox));
    const extension = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    const { stream } = await import(new URL("./api/openai-responses.js", ai));
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-vision-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(path.join(cwd, "fixture.png"), "fixture");
    const override = process.env.PI_VISION_MODELS;
    delete process.env.PI_VISION_MODELS;
    t.after(() => { if (override !== undefined) process.env.PI_VISION_MODELS = override; });
    let tool;
    extension.default({ registerTool(value) { tool = value; } });
    const calls = [];
    const efforts = [];
    const modelRegistry = {
        find: (provider, id) => ({ provider, id, input: ["text", "image"], reasoning: true, thinkingLevelMap: map,
            api: "openai-responses", baseUrl: "https://example.invalid/v1" }),
        hasConfiguredAuth: () => true,
        async complete(model, context, options) {
            calls.push(model.provider);
            if (model.provider === "kilo") return { stopReason: "error", errorMessage: "503" };
            // Exercise Pi's serializer and stop before any network request.
            await stream(model, context, {
                ...options, apiKey: "fixture",
                onPayload(value) { efforts.push(value.reasoning.effort); throw new Error("Captured payload"); },
            }).result();
            if (reject) {
                return { stopReason: "error", errorMessage:
                    `API error (400): {"message":"Unsupported value: 'none'. Supported values are: 'low', 'medium'.","param":"reasoning.effort"}` };
            }
            return { stopReason: "stop", content: [{ type: "text", text: "YES" }] };
        },
    };
    const run = tool.execute("test", { path: "fixture.png", question: "Is the form visible?" },
        undefined, undefined, { cwd, modelRegistry });
    if (reject) await assert.rejects(run, /reasoning\.effort/);
    else assert.equal((await run).details.model, "codex-lb/gpt-6.2-sol");
    assert.deepEqual(calls, ["kilo", "codex-lb"]);
    assert.deepEqual(efforts, [expected]);
});
