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
  ctx.model.provider = "zai-free";
  assert.equal(key(), undefined);
  assert.equal(hooks.context({messages},ctx), undefined);
});
