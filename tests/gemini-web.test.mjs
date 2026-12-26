import test from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";

test("Gemini projections isolate sessions and compactions without editing saved history", async () => {
  const code = stripTypeScriptTypes(readFileSync("extensions/gemini-web.ts", "utf8"));
  const hooks = {};
  (await import("data:text/javascript," + encodeURIComponent(code))).default({
    on: (name, handler) => hooks[name] = handler,
  });
  const ctx = {
    model: { provider: "gemini-web", id: "gemini-auto" },
    sessionManager: { getSessionId: () => "a", getBranch: () => [] },
  };
  const system = {role:"system",sections:{tools:"- read: Read files.\n\nAdditional tools may be available.",rules:"Keep me."},toolsAdded:[{name:"read"}]};
  const projected = hooks.context_with_system({messages:[system]},ctx).messages[0];
  assert.deepEqual(projected.sections,{rules:"Keep me."});
  assert.deepEqual(projected.toolsAdded,system.toolsAdded);
  assert.ok(system.sections.tools);
  const project = preamble => hooks.context_with_system({messages:[{role:"system",sections:{preamble}}]},ctx).messages[0].sections.preamble;
  const role = project("You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.");
  assert.match(role, /Gemini Web behind a gateway.*Pi runs separately.*Only Pi/);
  assert.doesNotMatch(role, /running inside pi/);
  assert.equal(project("Custom role"), "Custom role");
  const messages = [{role:"custom",customType:"auto-recover"}, {role:"assistant",stopReason:"error"}, {role:"user"}];
  assert.deepEqual(hooks.context({messages},ctx).messages, [messages[2]]);
  assert.equal(messages.length, 3);
  const key = () => hooks.before_provider_request({payload:{}},ctx)?.prompt_cache_key;
  const first = key();
  assert.match(first, /^pi:[a-f0-9]{64}$/);
  assert.equal(first, key());
  ctx.sessionManager.getSessionId = () => "b";
  assert.notEqual(first, key());
  const second = key();
  ctx.sessionManager.getBranch = () => [{type:"compaction",id:"review"}];
  assert.notEqual(second, key());
  const footer = readFileSync("extensions/require-review-gate.ts", "utf8")
    .match(/const HANDOFF_FORMAT =\s+"([^"]+)\\n"/)[1];
  const assignment = {role:"custom",customType:"task-resume",
    content:"Requirement #4\nReply with one line:\nHandoff: <outcome + evidence, max 1000 characters>\nBlocked: <unresolved check and cause>"};
  for (const heading of ["Reply with one line:", footer]) {
    const current = {...assignment, content:assignment.content.replace("Reply with one line:", heading)};
    const user = {...current,role:"user"};
    const result = hooks.context({messages:[current,user]},ctx).messages;
    assert.match(result[0].content, /Requirement #4/);
    assert.match(result[0].content, /{"answer":"Handoff: .*1000 characters>"}/);
    assert.match(result[0].content, /{"answer":"Blocked: /);
    assert.doesNotMatch(result[0].content, /Reply with one line/);
    assert.equal(result[1],user);
    assert.equal(hooks.context({messages:result},ctx).messages[0].content,result[0].content);
  }
  const replacement = {...assignment,content:"Revised contract. Discard prior assignments.\n"+assignment.content};
  assert.equal(hooks.context({messages:[assignment,replacement]},ctx).messages.length,1);
  ctx.model.provider = "other";
  assert.equal(key(), undefined);
  assert.equal(hooks.context({messages},ctx), undefined);
});
