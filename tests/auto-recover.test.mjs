import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const source = readFileSync(new URL("../extensions/auto-recover.ts", import.meta.url), "utf8");
const { default: register } = await import(
    `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`
);
const quotaError =
    'kilo API error (429): {"error":"Rate limit exceeded","error_type":"rate_limit_exceeded",' +
    '"message":"Free model usage limit reached. Please try again later, or switch to a paid model or your own API key."}';
const upstreamError =
    'kilo API error (429): {"message":"Provider returned error","code":429,"metadata":{"raw":"Temporarily rate-limited upstream."}}';
const tenMinutes = 600_000;

async function session(t, { provider = "kilo", installed = true, inputCost = 0, mode = "tui" } = {}) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const handlers = new Map();
    const messages = [];
    const notices = [];
    const compactions = [];
    const ctx = {
        model: { provider, cost: { input: inputCost, output: 0 } },
        mode,
        hasUI: true,
        modelRegistry: { getProvider: id => installed && id === "kilo" ? {} : undefined },
        isIdle: () => true,
        getContextUsage: () => ({ tokens: 25_000 }),
        ui: {
            notify: (message, level) => notices.push({ message, level }),
            setStatus: () => {},
        },
        compact: options => compactions.push(options),
    };
    const overrides = ["PI_AUTO_RECOVER", "PI_AUTO_RECOVER_MAX", "PI_AUTO_RECOVER_COOLDOWN_S"];
    const original = Object.fromEntries(overrides.map(key => [key, process.env[key]]));
    try {
        for (const key of overrides) delete process.env[key];
        register({
            on: (event, handler) => handlers.set(event, handler),
            sendMessage: (message, options) => messages.push({ message, options }),
        });
    } finally {
        for (const key of overrides) {
            if (original[key] === undefined) delete process.env[key];
            else process.env[key] = original[key];
        }
    }
    const emit = (name, event = {}) => handlers.get(name)(event, ctx);
    const fail = async (errorMessage, origin = ctx.model.provider) => {
        await emit("message_end", { message: { role: "assistant", provider: origin, stopReason: "error", errorMessage } });
        await emit("agent_before_settle", { outcome: "error" });
        await emit("agent_settled", { aborted: false });
    };
    await emit("session_start");
    return { ctx, emit, fail, messages, notices, compactions };
}

test("Kilo's signed-in hourly quota waits through an hour without a compaction request", async t => {
    const h = await session(t, { mode: "rpc" });
    for (let attempt = 1; attempt <= 7; attempt++) {
        await h.fail(quotaError);
        t.mock.timers.tick(tenMinutes - 1);
        assert.equal(h.messages.length, attempt - 1);
        t.mock.timers.tick(1);
        assert.equal(h.messages.length, attempt);
        assert.equal(h.messages.at(-1).message.details.attempt, attempt);
        assert.equal(h.messages.at(-1).message.details.max, 7);
        assert.equal(h.messages.at(-1).options.triggerTurn, true);
        await h.emit("before_agent_start", { messageType: "custom" });
    }
    await h.fail(quotaError);
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 7);
    assert.equal(h.compactions.length, 0);
    assert.match(h.notices.at(-1).message, /giving up after 7 hourly quota recoveries/);
});

for (const [format, error] of [
    ["Chat Completions", '429 "Rate limit exceeded"'],
    ["Responses", 'kilo API error (429): 429 "Rate limit exceeded"'],
    ["public docs", '429: {"message":"Rate limit exceeded for free models. Please try again later.","code":429}'],
]) {
    test(`the Kilo free-model quota matches the ${format} error format`, async t => {
        const h = await session(t);
        await h.fail(error);
        t.mock.timers.tick(tenMinutes - 1);
        assert.equal(h.messages.length, 0);
        assert.equal(h.compactions.length, 0);
        t.mock.timers.tick(1);
        assert.equal(h.messages.length, 1);
    });
}

test("Kilo's signed-out promotion quota prompts login without scheduling a retry", async t => {
    const h = await session(t);
    await h.fail('kilo API error (429): {"code":"PROMOTION_MODEL_LIMIT_REACHED","message":"Sign up for free to continue."}');
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 0);
    assert.equal(h.compactions.length, 0);
    assert.match(h.notices.at(-1).message, /Run \/login kilo/);
});

test("an upstream Kilo throttle uses the short schedule and resumes directly", async t => {
    const h = await session(t);
    for (const [index, wait] of [60_000, 120_000, 240_000].entries()) {
        await h.fail(upstreamError);
        t.mock.timers.tick(wait - 1);
        assert.equal(h.messages.length, index);
        t.mock.timers.tick(1);
        assert.equal(h.compactions.length, 0);
        assert.equal(h.messages.at(-1).options.triggerTurn, true);
        assert.equal(h.messages.length, index + 1);
        assert.equal(h.messages.at(-1).message.details.max, 3);
    }
    await h.fail(upstreamError);
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 3);
    assert.match(h.notices.at(-1).message, /giving up after 3 transient error recoveries/);
});

test("a bare throttle on a paid model uses the short schedule", async t => {
    const h = await session(t, { inputCost: 1 });
    await h.fail('kilo API error (429): 429 "Rate limit exceeded"');
    t.mock.timers.tick(60_000);
    assert.equal(h.compactions.length, 0);
    assert.equal(h.messages.length, 1);
});

test("other providers never trigger recovery and a missing Kilo provider shows its install command", async t => {
    const h = await session(t, { provider: "anthropic", installed: false });
    assert.match(h.notices[0].message, /pi install git:github\.com\/Kilo-Org\/kilo-pi-provider/);
    assert.equal(h.notices[0].level, "warning");
    await h.fail(quotaError);
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 0);
    assert.equal(h.compactions.length, 0);
    assert.equal(h.notices.length, 1);
});

test("switching away from Kilo cancels both retry schedules", async t => {
    const h = await session(t);
    assert.equal(h.notices.length, 0);
    await h.fail(quotaError);
    h.ctx.model = { provider: "anthropic" };
    await h.emit("model_select");
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 0);

    h.ctx.model = { provider: "kilo", cost: { input: 0, output: 0 } };
    await h.emit("model_select");
    await h.fail(upstreamError);
    t.mock.timers.tick(59_999);
    h.ctx.model = { provider: "anthropic" };
    await h.emit("model_select");
    await h.fail(quotaError, "kilo");
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 0);
});

test("permanent Kilo errors stop without scheduling and a successful response resets recovery", async t => {
    const h = await session(t);
    await h.fail('kilo API error (402): {"message":"Insufficient balance.","code":402}');
    t.mock.timers.tick(tenMinutes);
    assert.match(h.notices.at(-1).message, /error looks permanent/);
    assert.equal(h.messages.length, 0);

    await h.fail(quotaError);
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.at(-1).message.details.attempt, 1);
    await h.emit("message_end", { message: { role: "assistant", provider: "kilo", stopReason: "toolUse" } });
    await h.fail(quotaError);
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 2);
    assert.equal(h.messages.at(-1).message.details.attempt, 1);
});

test("recovery never checks token usage or compacts the session", async t => {
    const h = await session(t);
    h.ctx.getContextUsage = t.mock.fn(() => undefined);
    await h.fail(upstreamError);
    t.mock.timers.tick(60_000);
    assert.equal(h.ctx.getContextUsage.mock.callCount(), 0);
    assert.equal(h.compactions.length, 0);
    assert.equal(h.messages.length, 1);
    assert.doesNotMatch(h.messages[0].message.content, /compact/i);
});

for (const event of ["before_agent_start", "session_shutdown"]) {
    test(`${event} cancels a pending transient retry`, async t => {
        const h = await session(t);
        await h.fail(upstreamError);
        await h.emit(event, { messageType: "user" });
        t.mock.timers.tick(60_000);
        assert.equal(h.messages.length, 0);
    });
}

const overloaded = '429: {"code":"1305","message":"The service may be temporarily overloaded, please try again later"}';
for (const id of ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"]) {
    test(id + " resumes after overload with bounded backoff and resets after success", async t => {
        const h = await session(t, { provider: "zai-free", installed: false });
        h.ctx.model.id = id;
        assert.deepEqual(h.notices, []);
        for (const [i, wait] of [60000, 120000, 240000].entries()) {
            await h.fail(overloaded);
            t.mock.timers.tick(wait - 1);
            assert.equal(h.messages.length, i);
            t.mock.timers.tick(1);
            assert.equal(h.messages.length, i + 1);
            assert.match(h.messages[i].message.content, /Z\.ai Free/);
            assert.equal(h.messages[i].options.triggerTurn, true);
            await h.emit("before_agent_start", { messageType: "custom" });
        }
        await h.fail(overloaded);
        t.mock.timers.tick(tenMinutes);
        assert.equal(h.messages.length, 3);
        await h.emit("message_end", { message: { role: "assistant", provider: "zai-free", stopReason: "toolUse" } });
        await h.fail('429: {"code":1302}');
        t.mock.timers.tick(60000);
        assert.equal(h.messages.length, 4);
        assert.deepEqual(h.compactions, []);
    });
}

test("Z.ai skips billing, invalid requests, unrelated models and stale timers", async t => {
    const h = await session(t, { provider: "zai-free" });
    h.ctx.model.id = "glm-4.7-flash";
    await h.fail('429: {"code":"1113"}');
    await h.fail("401: invalid API key");
    await h.fail("400: invalid request");
    await h.fail(overloaded, "kilo");
    h.ctx.model.id = "glm-4.7-flashx";
    await h.fail(overloaded);
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 0);
    h.ctx.model.id = "glm-4.7-flash";
    await h.fail("503: unavailable");
    assert.match(h.notices.at(-1).message, /waiting 60s/);
    h.ctx.model.id = "glm-4.5-flash";
    t.mock.timers.tick(tenMinutes);
    assert.equal(h.messages.length, 0);
});
