import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { injection, withTaskScope, toolsSource, validateToolArguments } from "./task-scope.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const schema = readFileSync(path.join(project, "skills/odoo-task-requirements/requirements.schema.json"), "utf8");
const example = JSON.parse(readFileSync(path.join(project, "skills/odoo-task-requirements/requirements.example.json"), "utf8"));
const extensionUrl = new URL("../extensions/require-review-gate.ts", import.meta.url);
const source = withTaskScope(stripTypeScriptTypes(readFileSync(extensionUrl, "utf8")))
    .replace(/import \{ createEditTool.*from "@earendil-works\/pi-coding-agent";/, `
        const createEditTool = (_cwd, { operations }) => ({
            async execute(_id, { path, edits }) {
                let text = (await operations.readFile(path)).toString();
                for (const { oldText, newText } of edits) text = text.replace(oldText, newText);
                await operations.writeFile(path, text);
            },
        });
    `)
    .replace('import { Type } from "typebox";', 'const Type = new Proxy({}, {get: () => () => ({})});')
    .replaceAll("import.meta.url", JSON.stringify(extensionUrl.href));
const guideline = "odoo-guidelines/guidelines/orm.md";
const reviewSkill = "odoo-review/SKILL.md";
const schemaReference = "odoo-task-requirements/requirements.schema.json";
async function harness(t, {
    count = 1, contextTokens = 100, contextWindow = 1_048_576, planning = false, taskPrompt = injection,
    configureTask, beforeContract = false,
} = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "pi-review-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, "repo");
    const skills = path.join(root, "skills");
    const upstream = path.join(root, "community", "skills");
    const logs = path.join(root, "log");
    const file = path.join(logs, "migration_requirements.json");
    function put(target, text) {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, text);
    }
    mkdirSync(repo);
    mkdirSync(logs);
    const config = path.join(root, "config", "odoo.conf");
    put(config, "[options]\n");
    put(path.join(skills, schemaReference), schema);
    for (const relative of [guideline, reviewSkill]) {
        put(path.join(skills, relative), `# ${relative}\nReview reference.\n`);
        put(path.join(upstream, relative), `# ${relative}\nCheckout reference.\n`);
    }
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Review Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Base"]);
    const task = structuredClone(example);
    task.addons = [repo];
    task.commitPlan = []; // Default fixture has no remaining implementation work.
    task.requirements = Array.from({ length: count }, (_, index) => ({ ...structuredClone(example.requirements[0]), id: String(index + 1) }));
    task.base.commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    configureTask?.(task);
    const h = { root, repo, skills, upstream, file, config, task, messages: [], notices: [], entries: [], decisions: [], compactions: 0,
        contextUsage: { tokens: contextTokens, contextWindow },
    };
    // Scratch paths are intentionally excluded from code-edit tracking. Restore the edited
    // repository as a real resumed session would, while keeping all fixtures in /tmp.
    h.entries.push({ type: "custom", customType: "review-gate-state", data: {
        codeEdited: true, requirementsTouched: true, editedDirs: [repo], task: { status: "open" },
    } });
    const previous = {};
    for (const [key, value] of Object.entries({ ODOO_LOG_DIR: logs, PI_SKILLS_DIR: skills, ODOO_SKILLS_DIR: upstream })) {
        previous[key] = process.env[key];
        process.env[key] = value;
    }
    let extension, tools;
    try {
        tools = await import(`data:text/javascript;base64,${Buffer.from(toolsSource).toString("base64")}#${root}`);
        extension = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${root}`);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
    const handlers = new Map();
    const bus = new Map();
    const pi = {
        events: { on: (name, fn) => bus.set(name, fn), emit: (name, data) => bus.get(name)?.(data) },
        registerTool: tool => {
            (h.tools ??= {})[tool.name] = async params => tool.execute("check",
                validateToolArguments(tool, { name: tool.name, arguments: params }), undefined, undefined, ctx);
            h.verify = h.tools.odoo_verify;
        },
        exec: (...args) => h.exec(...args),
        on: (name, handler) => {
            if (!handlers.has(name)) handlers.set(name, new Set());
            handlers.get(name).add(handler);
            return () => handlers.get(name)?.delete(handler);
        },
        appendEntry: (customType, data) => h.entries.push({ type: "custom", customType, data: structuredClone(data) }),
        sendMessage: message => h.messages.push(message),
    };
    h.bus = pi.events;
    const load = () => {
        handlers.clear();
        bus.clear();
        extension.default(pi);
        assert.equal(h.verify, undefined, "review gate must not register the verifier");
        tools.default(pi);
    };
    load();
    const ctx = h.ctx = {
        cwd: repo,
        isIdle: () => false,
        sessionManager: { getBranch: () => h.entries },
        getContextUsage: () => h.contextUsage,
        ui: { notify: message => h.notices.push(message) },
        compact: ({ onComplete }) => {
            h.compactions++;
            h.compaction = h.emit("session_compact").then(onComplete);
        },
    };
    h.emit = async (name, event = {}) => {
        if (name === "before_agent_start") {
            event.systemPromptOptions = { selectedTools: ["odoo_verify"], sections: {} };
            h.rules = event.systemPromptOptions.sections;
        }
        for (const handler of handlers.get(name) ?? []) {
            const result = await handler(event, ctx);
            if (result) return result;
        }
    };
    let call = 0;
    h.write = async (target, text, isError = false) => {
        const event = { toolName: "write", toolCallId: `write-${++call}`, input: { path: target, content: text } };
        const decision = await h.emit("tool_call", event);
        if (decision?.block) return decision.reason;
        if (!isError) {
            put(target, text);
            // Filesystem timestamps can lag Date.now() slightly; make freshness deterministic.
            const timestamp = new Date(Date.now() + 1000);
            utimesSync(target, timestamp, timestamp);
        }
        await h.emit("tool_result", { ...event, isError, content: [{ type: "text", text: isError ? "Write failed" : "Written" }] });
    };
    h.editPlan = async (oldText, newText) => {
        const event = { toolName: "edit", toolCallId: `edit-${++call}`, input: { path: file, edits: [{ oldText, newText }] } };
        const decision = await h.emit("tool_call", event);
        if (decision?.block) return decision.reason;
        const before = readFileSync(file, "utf8");
        assert.ok(before.includes(oldText));
        put(file, before.replace(oldText, newText));
        await h.emit("tool_result", { ...event, isError: false });
    };
    h.scriptPlan = async (next, isError = false) => {
        const script = path.join(root, "update_contract.mjs");
        put(script, 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], process.argv[3]);');
        const event = { toolName: "bash", toolCallId: `script-${++call}`, input: { command: `node ${script}` } };
        assert.equal(await h.emit("tool_call", event), undefined);
        execFileSync(process.execPath, [script, file, JSON.stringify(next)]);
        return h.emit("tool_result", { ...event, isError });
    };
    h.saveReview = async review => {
        task.review = review;
        await h.write(file, JSON.stringify(task));
    };
    h.read = async (relative, { fail = false, result = true, checkout = false } = {}) => {
        const target = path.join(checkout ? upstream : skills, relative);
        const event = { toolName: "read", toolCallId: `read-${++call}`, input: { path: target } };
        await h.emit("tool_call", event);
        if (result) await h.emit("tool_result", {
            ...event, isError: fail,
            content: [{ type: "text", text: fail ? "Read failed" : readFileSync(target, "utf8") }],
        });
    };
    h.finish = async (outcome = "completed") => {
        const decision = await h.emit("agent_before_settle", { outcome, entries: [] });
        h.decisions.push(decision);
        if (decision?.continue) h.messages.push(...decision.entries.filter(entry => entry.type === "custom_message"));
        else await h.emit("agent_settled", { aborted: outcome !== "completed" });
        if (h.compaction) {
            await h.compaction;
            h.compaction = undefined;
        }
        return decision;
    };
    h.reload = async (resume = true) => {
        delete h.verify;
        load();
        await h.emit("session_start");
        if (resume) await h.emit("before_agent_start", { messageType: "custom", message: { customType: "review-gate" } });
    };
    h.state = () => h.entries.at(-1)?.data.task;
    h.review = () => ({
        results: task.requirements.map(({ id }) => ({ id, passes: true, evidence: "Observed fixture check" })),
        reviewedFiles: ["models/loan.py"], guidelinesRead: [guideline], findings: [],
    });
    await h.emit("session_start");
    h.entries.push({ type: "message", message: { role: "user", content: taskPrompt } });
    await h.emit("before_agent_start", { messageType: "user", prompt: taskPrompt });
    if (beforeContract) return h;
    assert.equal(await h.write(file, JSON.stringify(task)), undefined);
    if (planning) return h;
    await h.write(path.join(repo, "models/loan.py"), "# Migration fixture\n");
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/, "Starting an edited task must request a review before accepting evidence");
    await h.read(reviewSkill);
    return h;
}

test("managed tools can run on a clean checkout before a contract exists", async t => {
    const h = await harness(t, { beforeContract: true });
    writeFileSync(path.join(h.repo, "__manifest__.py"), "{}");
    execFileSync("git", ["-C", h.repo, "add", "."]);
    execFileSync("git", ["-C", h.repo, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "Fixture"]);
    const head = execFileSync("git", ["-C", h.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const addons = [h.repo];
    const database = "test_repo";
    h.exec = (_cmd, args) => {
        if (args.includes("--database")) {
            assert.equal(args[args.indexOf("--base") + 1], head);
            return { code: 0, stdout: JSON.stringify({ module: "repo", checks: ["suite"], log: "qa", screenshots: [] }) };
        }
        assert.deepEqual(JSON.parse(args.at(-3)), { addons, database });
        if (args.at(-4) === "odoo_source") assert.equal(JSON.parse(args.at(-1)).base, head);
        return { code: 0, stdout: "OK" };
    };
    await h.tools.odoo_module({ addons, action: "status" });
    await h.tools.odoo_source({ addons, action: "check-diff" });
    await h.tools.odoo_test({ addons });
    await h.tools.odoo_shell({ addons, code: "print(env.user)" });
    await h.tools.odoo_db({ addons, action: "dump" });
    await h.tools.odoo_i18n({ addons, action: "export" });
    await h.tools.odoo_populate({ addons, action: "prepare" });
    await assert.rejects(h.tools.odoo_server({ addons, action: "stop" }), /No server owned/);
    await h.verify({ addons, database });
    assert.equal(existsSync(h.file), false);
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    h.exec = (_cmd, args) => {
        assert.equal(JSON.parse(args.at(-1)).base, h.task.base.commit);
        return { code: 0, stdout: "OK" };
    };
    await h.tools.odoo_source({ addons, action: "check-diff" });
});

test("schema in guidelinesRead receives a correction, then a valid review completes", async t => {
    const h = await harness(t);
    await h.read(guideline);
    await h.read(schemaReference);
    const review = h.review();
    review.guidelinesRead.push(schemaReference);
    await h.saveReview(review);
    const { review: invalidReview, ...contractBefore } = JSON.parse(readFileSync(h.file, "utf8"));
    await h.finish();
    assert.match(h.messages.at(-1).content, /Remove.*JSON/s, "Misclassified JSON needs a removal instruction, not an impossible reread");
    assert.doesNotMatch(h.messages.at(-1).content, /lists files not opened[^\n]*requirements\.schema\.json/, "The schema must not be treated as an unread guideline");
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "Correcting only review metadata must permit completion with genuine reads intact");
    const { review: correctedReview, ...contractAfter } = JSON.parse(readFileSync(h.file, "utf8"));
    assert.deepEqual(contractAfter, contractBefore, "Review metadata recovery must leave the requirements contract unchanged");
});

test("a genuine unread guideline still blocks until successfully read", async t => {
    const h = await harness(t);
    await h.saveReview(h.review());
    await h.finish();
    assert.match(h.messages.at(-1).content, /Open.*read tool.*orm\.md/s, "An unread guideline must name the read tool and the missing reference");
    assert.notEqual(h.state().status, "complete");
    await h.read(guideline);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

for (const options of [{ fail: true }, { result: false }]) {
    test(`an unsuccessful read does not count: ${JSON.stringify(options)}`, async t => {
        const h = await harness(t);
        await h.read(guideline, options);
        await h.saveReview(h.review());
        await h.finish();
        assert.notEqual(h.state().status, "complete", "Only a completed, successful read may satisfy review freshness");
        await h.read(guideline);
        await h.finish();
        assert.equal(h.state().status, "complete");
    });
}

test("shell text mentioning a reference is not read evidence", async t => {
    const h = await harness(t);
    const event = { toolName: "bash", toolCallId: "echo", input: { command: `echo cat ${path.join(h.skills, guideline)}` } };
    await h.emit("tool_call", event);
    await h.emit("tool_result", { ...event, isError: false, content: [{ type: "text", text: guideline }] });
    await h.saveReview(h.review());
    await h.finish();
    assert.notEqual(h.state().status, "complete", "Echoing a path must not be credited as a reference read");
});

test("official checkout guideline reads use the same skills-relative identity", async t => {
    const h = await harness(t);
    await h.read(guideline, { checkout: true });
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "The official checkout must remain usable when installed guideline copies differ");
});

for (const reference of ["orm.md", "/tmp/orm.md", "../odoo-guidelines/orm.md", "odoo-guidelines/../orm.md", "odoo-guidelines/guidelines/orm.md#methods", "odoo-guidelines//orm.md", "odoo-task-requirements/requirements.example.json"]) {
    test(`invalid review reference is actionable: ${reference}`, async t => {
        const h = await harness(t);
        const review = h.review();
        review.guidelinesRead = [reference];
        await h.saveReview(review);
        await h.finish();
        assert.match(h.messages.at(-1).content, /skills-relative Markdown/, "Invalid reference paths need the same normalized path contract as the skill");
        assert.notEqual(h.state().status, "complete");
    });
}

test("metadata rewrites cannot keep an unchanged rejection looping", async t => {
    const h = await harness(t);
    for (let attempt = 0; attempt < 8; attempt++) {
        const review = h.review();
        review.results[0].evidence = `Metadata rewrite ${attempt}`;
        await h.saveReview(review);
        await h.finish();
    }
    assert.match(h.messages.at(-1).content, /stalled/i, "Repeated identical problems must stop automatic retries even if review metadata changes");
    assert.match(h.messages.at(-1).content, /not.*complete|did not pass/i, "The stalled exit must explicitly disclose that review has not passed");
    assert.notEqual(h.state().status, "complete");
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "A user continuation must allow genuine recovery after a stalled review");
});

test("alternating rejected reviews also stop automatic retries", async t => {
    const h = await harness(t);
    for (let attempt = 0; attempt < 7; attempt++) {
        const review = h.review();
        if (attempt % 2 === 0) review.guidelinesRead.push(schemaReference);
        await h.saveReview(review);
        await h.finish();
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/);
    const requests = h.messages.length;
    await h.finish();
    assert.equal(h.messages.length, requests);
    assert.notEqual(h.state().status, "complete");
});

test("unmet MUSTs and missing changed files remain blocking", async t => {
    const h = await harness(t);
    await h.read(guideline);
    const review = h.review();
    review.results[0].passes = false;
    review.reviewedFiles = [];
    await h.saveReview(review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Every MUST must pass/);
    assert.match(h.messages.at(-1).content, /missing 1 changed file/);
    assert.notEqual(h.state().status, "complete");
});

test("injected requirements skill reopens completion without a raw slash command", async t => {
    const h = await harness(t);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
    const prompt = '<skill name="odoo-task-requirements" location="/skills/odoo-task-requirements/SKILL.md">\nInjected instructions\n</skill>\n\nReview again';
    await h.emit("before_agent_start", { messageType: "user", prompt });
    assert.equal(h.state().status, "reopened");
});

test("35 passing requirements finish normally with an empty findings array", async t => {
    const h = await harness(t, { count: 35 });
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "The reported 35/35 case must finish once the review reference contract is satisfied");
});

test("an unfinished review needs fresh reads again after reload", async t => {
    const h = await harness(t);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.reload();
    await h.finish();
    await h.saveReview(h.review());
    await h.finish();
    assert.match(h.messages.at(-1).content, /odoo-review\/SKILL\.md/, "A previous session's review skill read must not satisfy a new request");
    assert.notEqual(h.state().status, "complete");
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a malformed review remains repairable after reload", async t => {
    const h = await harness(t);
    const review = h.review();
    review.guidelinesRead.push(schemaReference);
    await h.saveReview(review);
    await h.reload();
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "Invalid old review metadata must not make session recovery impossible");
});

for (const contextTokens of [60_000, 114_689, 245_760]) {
    test(`the simulated 262144-token window keeps context intact at ${contextTokens} tokens`, async t => {
        const h = await harness(t, { contextTokens });
        assert.equal(h.compactions, 0, "The gate must retain context until the simulated window has less than 16384 tokens free");
        assert.notEqual(h.state().status, "complete", "Skipping compaction must still request the required review");
    });
}

test("gate compaction preserves a usable review request above the simulated window's reserve", async t => {
    const h = await harness(t, { contextTokens: 245_761 });
    assert.equal(h.compactions, 1, "A large context should compact before the first review request");
    await h.emit("session_compact");
    assert.match(h.messages.at(-1).content, /Resume the requested odoo-review/);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "Reads after the compacted request must satisfy freshness");
});

test("a smaller configured context window lowers the gate's compaction trigger", async t => {
    const h = await harness(t, { contextTokens: 49_152, contextWindow: 65_536 });
    assert.equal(h.compactions, 0, "Exactly 16384 free tokens must not trigger compaction");
    h.contextUsage.tokens++;
    await h.finish();
    assert.equal(h.compactions, 1, "A smaller actual window must compact when its remaining space falls below the reserve");
});

for (const contextUsage of [undefined, { tokens: null, contextWindow: 262_144 }]) {
    test(`unknown context usage does not force compaction: ${JSON.stringify(contextUsage)}`, async t => {
        const h = await harness(t);
        const before = h.messages.length;
        h.contextUsage = contextUsage;
        await h.finish();
        assert.equal(h.compactions, 0, "Unknown usage, including after compaction, is not evidence of context pressure");
        assert.equal(h.messages.length, before + 1, "The review continuation must still be delivered without compaction");
    });
}

test("a new set of blockers gets its own retry budget", async t => {
    const h = await harness(t);
    const review = h.review();
    review.guidelinesRead.push(schemaReference);
    for (let attempt = 0; attempt < 3; attempt++) {
        await h.saveReview(review);
        await h.finish();
    }
    for (let attempt = 0; attempt < 3; attempt++) {
        await h.saveReview(h.review());
        await h.finish();
    }
    assert.equal(h.notices.length, 0, "Repairing invalid metadata changes the problem and must allow time for the next recovery step");
    await h.read(guideline);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("failed code writes cannot prevent a stalled-review exit", async t => {
    const h = await harness(t);
    for (let attempt = 0; attempt < 6; attempt++) {
        await h.saveReview(h.review());
        await h.write("/virtual/addons/loan.py", "failed edit", true);
        await h.finish();
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/, "A failed code-edit result cannot reset the unchanged-problem counter");
    assert.notEqual(h.state().status, "complete");
});

test("provider errors and aborts do not trigger review continuation", async t => {
    const h = await harness(t);
    const before = h.messages.length;
    await h.finish("error");
    await h.finish("aborted");
    assert.equal(h.messages.length, before, "The gate must leave provider-error recovery and user aborts to their own lifecycle");
    assert.notEqual(h.state().status, "complete");
});

async function addonFixture(t) {
    const h = await harness(t);
    await h.read(guideline);
    await h.write(path.join(h.repo, "__manifest__.py"), "{}\n");
    h.commit = () => {
        execFileSync("git", ["-C", h.repo, "add", "."]);
        execFileSync("git", ["-C", h.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "[IMP] repo: verify loan"]);
    };
    h.commit();
    await h.saveReview({ ...h.review(), reviewedFiles: ["__manifest__.py", "models/loan.py"] });
    h.params = { addons: [h.repo], database: "test_repo" };
    h.report = { module: "repo", checks: ["passed"], log: "/logs/qa.json", commands: ["odoo-bin -u repo"], screenshots: [] };
    h.exec = (cmd, args) => {
        assert.equal(cmd, "env");
        if (args.at(-4) === "odoo_source") {
            assert.equal(JSON.parse(args.at(-1)).action, "check-diff");
            return { code: 0, stdout: "Static checks passed" };
        }
        assert.ok(args.includes(h.task.base.commit));
        assert.ok(args.some(arg => arg.endsWith("/odoo_tools/check_addon.py")));
        return { code: 0, stdout: JSON.stringify(h.report) };
    };
    return h;
}

function nextSteps(h) {
    const message = h.messages.at(-1).content;
    assert.match(message, /Next steps, highest priority first:/);
    return message.match(/^\d+\. .+$/gm);
}

test("a final run can supply images for inspection", async t => {
    const h = await addonFixture(t);
    const count = h.messages.length;
    h.report.screenshots = ["/tmp/thread.png", "/tmp/attachment.png"];
    await h.verify({ ...h.params, visual: true });
    for (const image of h.report.screenshots) {
        await h.emit("tool_result", { toolName: "describe_screenshot", input: { path: image }, isError: false });
    }
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.messages.length, count);
    assert.equal(h.state().status, "complete");
});

test("an absent review is requested before verification and saved last", async t => {
    const h = await addonFixture(t);
    await h.saveReview(null);
    await h.finish();
    const steps = nextSteps(h);
    assert.match(steps[0], /^1\. Resume the requested odoo-review/);
    assert.match(steps[1], /recheck the final changes/);
    assert.match(steps[2], /^3\. Inspect any .*describe_screenshot/);
    assert.match(steps[3], /^4\. Save a fresh review .*after all checks/);
    assert.notEqual(h.state().status, "complete");
});

test("a business failure after a passing suite explains when to rerun it", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    h.task.review.results[0].passes = false;
    await h.saveReview(h.task.review);
    await h.finish();
    const steps = nextSteps(h);
    assert.match(steps[0], /Every MUST must pass/);
    assert.match(steps.at(-3), /If fixes change code or fixtures, recheck the final changes/);
    assert.match(steps.at(-2), /describe_screenshot/);
    assert.match(steps.at(-1), /save review\.results last/);

    // Correcting a verdict without changing the code leaves the verified run valid.
    h.task.review.results[0].passes = true;
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a fresh review with evidence can complete without invoking an Odoo tool", async t => {
    const h = await addonFixture(t);
    await h.emit("session_compact");
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("edits after a saved review require fresh outcomes", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    await h.write(path.join(h.repo, "models/loan.py"), "# Another edit\n");
    h.commit();
    await h.finish();
    assert.notEqual(h.state().status, "complete");
    await h.verify(h.params);
    await h.finish();
    assert.notEqual(h.state().status, "complete", "The previous review predates the fix and the final suite");
    assert.match(h.messages.at(-1).content, /review.results.*after/i);
    assert.equal(nextSteps(h).length, 1);
    assert.doesNotMatch(h.messages.at(-1).content, /describe_screenshot|Run odoo_verify/);
    h.task.review.results[0].evidence = "Portal write on the confirmed loan raised AccessError on the final run";
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("failed rerun revokes earlier success and invalid databases never launch", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    let calls = 0;
    h.exec = () => { calls++; return { code: 1, stderr: "Test file never imported" }; };
    for (const database of ["non_task_db", "test_a,non_task_db", "test_a --dev=all", ""]) {
        await assert.rejects(h.verify({ addons: [h.repo], database }), /database.*test_<module>/);
    }
    assert.equal(calls, 0);
    await assert.rejects(h.verify(h.params), /never imported/);
    await h.finish();
    assert.notEqual(h.state().status, "complete");
});

test("a failed verification retains its blocker across compaction and fresh log names", async t => {
    const h = await addonFixture(t);
    for (let attempt = 1; attempt <= 4; attempt++) {
        h.exec = () => ({ code: 1, stderr: "install_lint failed (/tmp/check-" + attempt + ".log)\nFAIL: TestIndex" });
        await assert.rejects(h.verify(h.params), /install_lint failed/);
        await h.saveReview(h.task.review);
        if (attempt === 1) {
            await h.emit("session_compact");
            assert.match(h.messages.at(-1).content, /install_lint failed.*check-1\.log/);
        }
        await h.finish();
        const content = h.messages.at(-1).content;
        assert.match(content, /install_lint failed/);
        if (attempt < 4) {
            const steps = nextSteps(h);
            assert.match(steps[0], /Diagnose .*recheck/);
            assert.match(steps[1], /describe_screenshot/);
            assert.match(steps[2], /^3\. After verification passes .*save review\.results last/);
        }
        assert.notEqual(h.state().status, "complete");
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/);
    assert.doesNotMatch(h.messages.at(-1).content, /describe_screenshot|save review\.results/i);
});

test("inspection is required only for actual screenshots from a verified run", async t => {
    const h = await addonFixture(t);
    h.report.screenshots = ["/tmp/first.png", "/tmp/second.png"];
    await h.verify(h.params);
    const inspect = (file, isError) => h.emit("tool_result", { toolName: "describe_screenshot", input: { path: file }, isError });
    await inspect("/tmp/first.png", false);
    await inspect("/tmp/second.png", true);
    await h.saveReview(h.task.review);
    await h.finish();
    const steps = nextSteps(h);
    assert.equal(steps.length, 2);
    assert.match(steps[0], /^1\. Inspect .*describe_screenshot.*second\.png/);
    assert.doesNotMatch(steps[0], /first\.png/);
    assert.match(steps[1], /^2\. .*save review\.results last/);
    await inspect("/tmp/second.png", false);
    await h.finish();
    assert.notEqual(h.state().status, "complete", "The recorded verdict predates inspection of the second image");
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a script can submit the review after the final screenshot", async t => {
    const h = await addonFixture(t);
    h.report.screenshots = ["/tmp/final.png"];
    const saveWithScript = () => execFileSync(process.execPath, [
        "-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])",
        h.file, JSON.stringify(h.task),
    ]);
    await h.verify(h.params);
    saveWithScript();
    await h.emit("tool_result", { toolName: "describe_screenshot", input: { path: "/tmp/final.png" }, isError: false });
    await h.finish();
    assert.match(h.messages.at(-1).content, /predates.*Save review.results/);
    assert.notEqual(h.state().status, "complete");
    saveWithScript();
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("review cannot replace a requirement's check", async t => {
    const h = await harness(t);
    await h.read(guideline);
    h.task.requirements[0].checks = ["Look at the source"];
    assert.match(await h.write(h.file, JSON.stringify(h.task)), /contract/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)).requirements, example.requirements);
    writeFileSync(h.file, JSON.stringify({ ...h.task, review: h.review() }));
    await h.finish();
    assert.match(h.messages.at(-1).content, /Restore the original contract/);
    assert.notEqual(h.state().status, "complete");
});

test("Pi edit can submit the review but cannot downgrade the portal MUST in the same call", async t => {
    const h = await harness(t);
    const reviewEdit = { oldText: '"review":null', newText: '"review":' + JSON.stringify(h.review()) };
    const edit = edits => h.emit("tool_call", { toolName: "edit", toolCallId: "edit", input: { path: h.file, edits } });
    const downgrade = { oldText: '"priority":"must"', newText: '"priority":"should"' };
    assert.equal((await edit([reviewEdit, downgrade])).block, true);
    assert.equal(await edit([reviewEdit]), undefined);
    assert.equal(JSON.parse(readFileSync(h.file)).review, null, "The preview must never write to disk");
});

test("a normal prompt leaves the completed gate dormant until an injected revision", async t => {
    const h = await harness(t);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    await h.reload();
    await h.emit("before_agent_start", { messageType: "user", prompt: "Tell me about the portal rule" });
    h.task.review = null;
    h.task.requirements[0].checks.push("Check that the stored values are unchanged.");
    const entries = h.entries.length;
    assert.equal(await h.emit("tool_call", { toolName: "write", input: { path: h.file, content: JSON.stringify(h.task) } }), undefined);
    assert.equal(h.entries.length, entries);
    assert.equal(h.state().status, "complete");
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    assert.equal(h.state().status, "reopened");
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    const fresh = h.review();
    fresh.results[0].evidence = "Portal write raised AccessError and stored values did not change.";
    await h.saveReview(fresh);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("an injected script can update the baseline before upgrade and verification", async t => {
    const h = await harness(t, { planning: true });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const updated = { ...h.task, changes: ["Installed baseline", "Verified CRM registry"] };
    await h.scriptPlan(updated);
    await h.write(path.join(h.repo, "__manifest__.py"), "{}");
    const calls = [];
    h.exec = (_cmd, args) => {
        calls.push(JSON.parse(args.at(-1)));
        return { code: 0, stdout: "OK" };
    };
    await h.tools.odoo_module({ addons: [h.repo], action: "upgrade" });
    await h.reload();
    await h.tools.odoo_source({ addons: [h.repo], action: "check-diff" });
    await h.tools.odoo_test({ addons: [h.repo], mode: "registry" });
    await h.tools.odoo_test({ addons: [h.repo], mode: "suite" });
    assert.deepEqual(calls, [
        { action: "upgrade" }, { action: "check-diff", base: h.task.base.commit },
        { mode: "registry", base: h.task.base.commit }, { mode: "suite" },
    ]);
    assert.equal(h.messages.length, 0);
});

test("an injected script can revise commitments once and cannot switch the target", async t => {
    const h = await harness(t, { planning: true });
    const digest = () => h.entries.at(-1).data.plan.digest;
    const before = digest();
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    await h.scriptPlan({ ...h.task, addons: [path.join(h.repo, "other")] });
    assert.equal(digest(), before);
    const revised = structuredClone(h.task);
    revised.requirements[0].description = "Show the refusal to the portal user.";
    revised.requirements[0].checks = ["Check the refusal in the portal."];
    revised.changes.push("User requested a portal check.");
    await h.scriptPlan(revised);
    const accepted = digest();
    assert.notEqual(accepted, before);
    await h.scriptPlan(h.task);
    assert.equal(digest(), accepted);
    assert.match(await h.write(h.file, JSON.stringify(h.task)), /contract requirement 1/);
    await h.scriptPlan(revised);
    await h.finish();
    await h.scriptPlan({ ...revised, changes: [...revised.changes, "Attempt during review"] });
    assert.equal(digest(), accepted);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Restore the original contract/);
});

test("a stale or failed script requires a successful save under the injection", async t => {
    const h = await harness(t, { planning: true });
    const revised = { ...h.task, task: "New user request" };
    const before = h.entries.at(-1).data.plan.digest;
    await h.scriptPlan(revised);
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const readOnly = { toolName: "bash", toolCallId: "status", input: { command: "git status" } };
    await h.emit("tool_call", readOnly);
    await h.emit("tool_result", { ...readOnly, isError: false });
    assert.equal(h.entries.at(-1).data.plan.digest, before);
    await h.scriptPlan({ ...revised, addons: [path.join(h.repo, "another")] });
    assert.equal(h.entries.at(-1).data.plan.digest, before, "Reload must preserve the original addon after a stale save");
    await h.scriptPlan(revised, true);
    await h.emit("tool_call", readOnly);
    await h.emit("tool_result", { ...readOnly, isError: false });
    assert.equal(h.entries.at(-1).data.plan.digest, before);
    await h.scriptPlan(revised);
    assert.notEqual(h.entries.at(-1).data.plan.digest, before);
});

test("new checks and requirements survive revision, compaction and reload and need final evidence", async t => {
    const h = await harness(t, { planning: true });
    const extra = { ...h.task.requirements[0], id: "2", description: "Batch send skips leads without a user ID." };
    h.task.requirements.push(extra);
    h.task.requirements[0].checks.push("Verify the original values are preserved.");
    h.task.scope[0].guidelines.push("odoo-guidelines/guidelines/tests.md");
    h.task.scope = [{ ...h.task.scope[0], area: "addons/repo/tests/test_batch.py" }];
    h.task.changes.push("Added the missing ID scenario after inspecting the composer.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.emit("session_compact");
    assert.match(h.messages.at(-1).content, /2 requirements/);
    await h.reload();
    for (const remove of [
        plan => plan.requirements.pop(),
        plan => plan.requirements[0].checks.pop(),
        plan => plan.scope[0].guidelines.pop(),
        plan => plan.changes[0] = "Replaced history",
    ]) {
        const changed = structuredClone(h.task);
        remove(changed);
        assert.match(await h.write(h.file, JSON.stringify(changed)), /contract/);
    }
    h.task.changes.push("Confirmed on the installed registry.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.write(path.join(h.repo, "models/loan.py"), "# Fixture\n");
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    const partial = h.review();
    partial.results.pop();
    await h.saveReview(partial);
    await h.finish();
    assert.match(h.messages.at(-1).content, /missing requirement IDs: 2/);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("adaptive writes protect the contract against replacement and mixed edits", async t => {
    const h = await harness(t, { planning: true });
    for (const change of [
        plan => plan.task = "Different objective",
        plan => plan.base.branch = "other",
        plan => plan.base.commit = "abcdef0",
        plan => plan.addons = [path.join(h.repo, "other")],
        plan => plan.requirements[0].checks = ["A weaker check"],
        plan => plan.outOfScope.push("Portal checks"),
        plan => plan.requirements[0].id = "replaced",
        plan => plan.requirements[0].description = "A portal user can write.",
        plan => plan.requirements[0].priority = "should",
        plan => plan.requirements[0].source = "Other requirement",
        plan => plan.scope[0].area = "addons/other/models/lead.py",
        plan => plan.scope[0].guidelines = [],
    ]) {
        const changed = structuredClone(h.task);
        changed.changes.push("New information");
        change(changed);
        assert.match(await h.write(h.file, JSON.stringify(changed)), /contract/);
    }
    assert.match(await h.editPlan("models/library_loan.py", "../other/models/loan.py"), /inside the task addon/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, review: h.review() })), /review.*null/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, requirements: [...h.task.requirements, ...h.task.requirements] })), /Duplicate requirement/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
    await h.finish();
    assert.match(await h.editPlan('"changes":[]', '"changes":["new"]'), /frozen for review/);
});

test("overlapping plan edits cannot overwrite a newly accepted check", async t => {
    const h = await harness(t, { planning: true });
    const checks = h.task.requirements[0].checks;
    const proposed = ["Check the invoice.", "Check the receipt."];
    const attempts = await Promise.all(proposed.map(check =>
        h.editPlan(JSON.stringify(checks), JSON.stringify([...checks, check]))));
    assert.equal(attempts.filter(reason => !reason).length, 1);
    assert.match(attempts.find(Boolean), /Reread the file/);
    const saved = JSON.parse(readFileSync(h.file));
    assert.deepEqual(saved.requirements[0].checks, [...checks, proposed[attempts.indexOf(undefined)]]);
    assert.match(await h.write(h.file, JSON.stringify(h.task)), /contract requirement/);
});

test("failed writes do not bind a revision and script additions get the same protection", async t => {
    const h = await harness(t, { planning: true });
    const updated = structuredClone(h.task);
    updated.requirements[0].checks.push("Reopen the form to check persisted values.");
    const before = h.entries.at(-1).data.plan.digest;
    await h.write(h.file, JSON.stringify(updated), true);
    assert.equal(h.entries.at(-1).data.plan.digest, before);
    writeFileSync(h.file, JSON.stringify(updated));
    await h.emit("tool_result", { toolName: "bash", input: { command: "update task" }, isError: false });
    assert.notEqual(h.entries.at(-1).data.plan.digest, before);
    await h.reload();
    assert.match(await h.write(h.file, JSON.stringify(h.task)), /contract/);
    writeFileSync(h.file, JSON.stringify(h.task));
    await h.emit("tool_result", { toolName: "bash", input: { command: "replace task" }, isError: false });
    await h.write(path.join(h.repo, "__manifest__.py"), "{}");
    h.exec = () => ({ code: 0, stdout: "OK" });
    await h.tools.odoo_module({ addons: [h.repo], action: "status" });
    await h.finish();
    await h.finish();
    assert.match(h.messages.at(-1).content, /Restore the original contract/);
});

test("passing additions cannot dilute the original 90 percent threshold", async t => {
    const h = await harness(t, { planning: true });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    h.task.requirements[0].priority = "should";
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    for (let id = 2; id <= 10; id++) h.task.requirements.push({ ...h.task.requirements[0], id: String(id) });
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.reload();
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    h.task.changes.push("The user resumed the task.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    const review = h.review();
    review.results[0].passes = false;
    await h.saveReview(review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /90% of the original requirements/);
    assert.notEqual(h.state().status, "complete");
});

test("the contract requires a usable target list and cannot switch it on resume", async t => {
    const h = await harness(t, { planning: true });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const alternate = path.join(path.dirname(h.file), "other_requirements.json");
    for (const addons of [undefined, [], [h.repo, h.repo], [h.repo + "/../repo"], "all", "base", "addons/other", "repo,other", ["repo", "other"]]) {
        const content = JSON.stringify({ ...h.task, addons });
        assert.match(await h.write(alternate, content), /addon/);
        assert.match(await h.write(h.file, content), /addon/);
    }
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, addons: [path.join(h.repo, "other")] })), /targets.*repo/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
});

test("multi-addon scope stays pinned through reload and requires fresh shared evidence", async t => {
    const h = await harness(t, { planning: true, configureTask(task) {
        task.addons = ["fs_attachment", "fs_storage"].map(name => path.join(task.addons[0], name));
    } });
    const { addons } = h.task;
    const database = "test_fs_attachment";
    const reviewedFiles = [];
    for (const dir of addons) {
        assert.equal(await h.write(path.join(dir, "__manifest__.py"), "{}"), undefined);
        reviewedFiles.push(path.basename(dir) + "/__manifest__.py");
    }
    const commit = () => {
        execFileSync("git", ["-C", h.repo, "add", "."]);
        execFileSync("git", ["-C", h.repo, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "QA"]);
    };
    commit();
    await h.reload();
    const outside = path.join(h.root, "outside");
    const duplicate = path.join(outside, "fs_storage");
    execFileSync("git", ["init", "-q", outside]);
    mkdirSync(duplicate);
    writeFileSync(path.join(duplicate, "__manifest__.py"), "{}");
    assert.match(await h.write(path.join(duplicate, "models.py"), ""), /Edit only/);
    assert.match(await h.write(path.join(h.repo, "misc.py"), ""), /Edit only/);
    await assert.rejects(h.tools.odoo_module({ addons: [duplicate], action: "status" }), /declared addon/);
    await assert.rejects(h.tools.odoo_module({ addons: [addons[0], duplicate], action: "status" }), /one Git/);
    await assert.rejects(h.tools.odoo_test({ addons, selector: "tests/test_example.py" }), /one addon/);
    for (const invalid of [[], ["fs_storage"], [addons[1], addons[1]], [addons[1], duplicate]]) {
        await assert.rejects(h.tools.odoo_module({ addons: invalid, action: "status" }), /addon/);
    }
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    const review = { ...h.review(), reviewedFiles };
    for (const partial of [[addons[1]], [...addons].reverse()]) {
        await assert.rejects(h.verify({ addons: partial, database }), /all contract addons/);
    }
    h.exec = (_cmd, args) => {
        if (args.some(arg => arg.endsWith("operations.py"))) {
            assert.deepEqual(JSON.parse(args.at(-3)), { addons: [addons[1]], database });
            return { code: 0, stdout: "OK" };
        }
        assert.deepEqual(args.slice(args.indexOf("--base") - 2, args.indexOf("--base")), addons);
        return { code: 0, stdout: JSON.stringify({ module: "fs_attachment,fs_storage", checks: ["suite"], log: "qa", screenshots: [] }) };
    };
    await h.verify({ addons, database });
    await h.tools.odoo_shell({ addons: [addons[1]], code: "env.cr.commit()" });
    await h.finish();
    assert.notEqual(h.state().status, "complete");
    await h.verify({ addons, database });
    await h.write(path.join(addons[1], "__manifest__.py"), "{'name': 'Changed'}");
    commit();
    await h.finish();
    assert.notEqual(h.state().status, "complete");
    await h.verify({ addons, database });
    await h.saveReview(review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("managed tasks allow scratch writes and edits without opening paths outside /tmp", async t => {
    const h = await harness(t, { planning: true });
    const file = path.join(h.root, "scratch", "update_req.py");
    assert.equal(await h.write(file, "# temporary script"), undefined);
    await h.finish();
    const edit = target => h.emit("tool_call", { toolName: "edit", input: { path: target } });
    assert.equal(await edit(file), undefined);
    assert.equal(await h.write(file, "# updated script"), undefined);
    symlinkSync("/etc", path.join(h.root, "link"));
    symlinkSync("/virtual/missing", path.join(h.root, "dangling"));
    for (const target of ["/tmp-other/script", "/tmp/../etc/script", path.join(h.root, "link", "script"),
        path.join(h.root, "dangling")]) {
        assert.match((await edit(target)).reason, /Edit only/);
    }
});

test("a dependency remains readable but cannot become a target through edits, tools or Git", async t => {
    const h = await addonFixture(t);
    const other = path.join(h.repo, "addons", "other");
    const manifest = path.join(other, "__manifest__.py");
    assert.match(await h.write(manifest, "{}"), /Edit only.*repo/);
    mkdirSync(other, { recursive: true });
    writeFileSync(manifest, "{}");
    assert.equal(await h.emit("tool_call", { toolName: "read", input: { path: manifest } }), undefined);
    assert.match(await h.write(path.join(other, "models/lead.py"), "# change"), /Edit only.*repo/);
    await assert.rejects(h.tools.odoo_module({ addons: [other], action: "status" }), /targets.*repo/);
    h.task.review.reviewedFiles.push("addons/other/__manifest__.py");
    await h.saveReview(h.task.review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Keep changes within.*repo/);
    assert.notEqual(h.state().status, "complete");
    await h.emit("before_agent_start", { messageType: "user", prompt: "Unrelated question" });
    assert.equal(await h.emit("tool_call", { toolName: "edit", input: { path: manifest } }), undefined);
});

test("verification before review does not replace the review request", async t => {
    const h = await addonFixture(t);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    await h.verify(h.params);
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/);
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("an in-scope discovery proceeds through verification and review without an extra gate cycle", async t => {
    const h = await addonFixture(t);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    h.task.review = null;
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    h.task.changes.push("Confirmed the populated database has a pending loan.");
    h.task.requirements[0].checks.push("Check the loan after upgrade.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.tools.odoo_source({ addons: [h.repo], action: "check-diff" });
    await h.finish();
    const requests = h.messages.length;
    await h.verify(h.params);
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.verify(h.params);
    await h.saveReview({ ...h.review(), reviewedFiles: ["__manifest__.py", "models/loan.py"] });
    await h.finish();
    assert.equal(h.messages.length, requests);
    assert.equal(h.state().status, "complete");
});

test("the first planning write protects the business check through implementation and reload", async t => {
    const h = await harness(t, { planning: true });
    const changed = structuredClone(h.task);
    changed.requirements[0].checks = ["Check that the source mentions AccessError."];
    assert.match(await h.write(h.file, JSON.stringify(changed)), /contract/);
    await h.reload();
    assert.match(await h.write(h.file, JSON.stringify(changed)), /contract/);
    const alternate = path.join(path.dirname(h.file), "other_requirements.json");
    assert.match(await h.write(alternate, JSON.stringify(changed)), /contract/);
    writeFileSync(alternate, JSON.stringify(changed));
    const later = new Date(Date.now() + 5000);
    utimesSync(alternate, later, later);
    await h.finish();
    assert.ok(h.messages.at(-1).content.includes(h.file));
    assert.ok(!h.messages.at(-1).content.includes(alternate));
});

test("a mention cannot start a new contract and a failed planning write can be retried", async t => {
    const h = await harness(t, { planning: true });
    h.entries.length = 0;
    rmSync(h.file);
    await h.reload();
    const content = JSON.stringify(h.task);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Read odoo-task-requirements" });
    assert.equal(await h.write(h.file, content), undefined);
    assert.equal(h.entries.length, 0, "A normal prompt cannot bind a task");
    await h.finish();
    assert.equal(h.messages.length, 0);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, requirements: [] })), /requirements.*at least/);
    await h.write(h.file, content, true);
    assert.equal(h.entries.at(-1)?.data?.plan, undefined);
    assert.equal(await h.write(h.file, content), undefined);
    assert.equal(h.entries.at(-1).data.plan.file, h.file);
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/);
});

test("injected steering revises an open plan and starts a new review with fresh reads", async t => {
    const h = await harness(t);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.emit("message_start", { message: { role: "user", content: [{ type: "text", text: injection }] } });
    h.task.changes.push("Clarify the state to check after the denied write.");
    h.task.requirements[0].checks.push("Check the confirmed loan is unchanged.");
    assert.match(await h.write(h.file, JSON.stringify(h.task)), /review.*null/);
    h.task.review = null;
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/);
    await h.saveReview(h.review());
    await h.finish();
    assert.match(h.messages.at(-1).content, /Open.*read tool/);
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a failed portal check survives compaction until a committed fix, fresh run and review", async t => {
    const h = await addonFixture(t);
    const { review, ...original } = structuredClone(h.task);
    const run = h.exec;
    h.exec = () => ({ code: 1, stderr: "test_portal_write_denied: AccessError not raised" });
    await assert.rejects(h.verify(h.params), /AccessError not raised/);
    review.results[0] = { id: "1", passes: false, evidence: "The portal user edited a confirmed loan." };
    const finding = {
        id: "F1", file: "models/loan.py", location: "write", defect: "Portal edit accepted",
        scenario: "Portal user edits a confirmed loan", fix: "Deny the write", guideline: "judgement",
        status: "open", fixCommit: null,
    };
    review.findings.push(finding);
    await h.saveReview(review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Every MUST must pass/);
    const steps = nextSteps(h);
    assert.match(steps.join("\n"), /Every MUST must pass.*F1.*AccessError not raised.*recheck.*describe_screenshot.*save review\.results last/s);
    await h.emit("session_compact");
    assert.deepEqual(nextSteps(h), steps);
    assert.match(h.messages.at(-1).content, /context was compacted/);
    assert.match(h.messages.at(-1).content, /Portal users cannot edit a confirmed loan/);
    assert.match(h.messages.at(-1).content, /F1/);
    await h.write(path.join(h.repo, finding.file), "# Deny portal changes to confirmed loans\n");
    h.commit();
    finding.fixCommit = execFileSync("git", ["-C", h.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    h.exec = run;
    await h.verify(h.params);
    finding.status = "fixed";
    review.results[0] = { id: "1", passes: true, evidence: "test_portal_write_denied raised AccessError and the loan stayed confirmed." };
    await h.saveReview(review);
    await h.finish();
    assert.equal(h.state().status, "complete");
    const { review: recorded, ...finalPlan } = JSON.parse(readFileSync(h.file));
    assert.deepEqual(finalPlan, original);
    assert.deepEqual(recorded.findings, [finding]);
});

test("normal prompts and recovery cannot resume an open task or record new work", async t => {
    const h = await harness(t);
    assert.match(h.rules.odoo_workflow, /odoo_verify/);
    const entries = h.entries.length;
    const messages = h.messages.length;
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Continue" });
    assert.deepEqual(h.rules, {});
    await h.emit("tool_result", { toolName: "edit", input: { path: "/virtual/unrelated.py" }, isError: false });
    await h.emit("session_compact");
    await h.finish();
    await h.emit("before_agent_start", { messageType: "custom", message: { customType: "auto-recover" } });
    await h.finish();
    assert.equal(h.messages.length, messages);
    assert.equal(h.entries.length, entries);
    assert.equal(h.compactions, 0);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/);
});

test("idle compaction never queues a task reminder for the next user prompt", async t => {
    const h = await harness(t);
    const messages = h.messages.length;
    h.ctx.isIdle = () => true;
    await h.emit("session_compact");
    assert.equal(h.messages.length, messages);
});

test("plain steering cancels a pending review continuation without completing the task", async t => {
    const h = await harness(t, { planning: true, contextTokens: 300_000 });
    let pending;
    h.ctx.compact = options => { pending = options; };
    await h.finish();
    await h.emit("message_start", { message: { role: "user", content: "Explain this function" } });
    await h.emit("session_compact");
    pending.onComplete();
    await h.finish();
    assert.equal(h.messages.length, 0);
    assert.equal(h.state().status, "open");
});

test("unmanaged verification uses only working changes and never submits task evidence", async t => {
    const h = await addonFixture(t);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Check the working tree" });
    const head = execFileSync("git", ["-C", h.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    assert.notEqual(head, h.task.base.commit);
    await h.write(path.join(h.repo, "models/loan.py"), "# Local edit\n");
    h.exec = (_cmd, args) => {
        assert.equal(args[args.indexOf("--base") + 1], head);
        return { code: 0, stdout: JSON.stringify(h.report) };
    };
    const count = h.messages.length;
    await h.verify(h.params);
    await h.finish();
    assert.equal(h.messages.length, count);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    await h.finish();
    await h.read(reviewSkill);
    await h.read(guideline);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Commit intended changes/);
});

test("Odoo tools share the workspace config and let it supply addon discovery", async t => {
    const h = await addonFixture(t);
    const addon = h.repo;
    const configs = [];
    h.exec = (command, args) => {
        assert.equal(command, "env");
        assert.deepEqual(args.slice(0, 2), ["-u", "ODOO_ADDONS_PATH"]);
        assert.ok(!args.some(arg => arg.startsWith("ODOO_ADDONS_PATH=")));
        configs.push(args.find(arg => arg.startsWith("ODOO_RC=")));
        return { code: 0, stdout: JSON.stringify(h.report) };
    };
    await h.tools.odoo_module({ addons: [addon], action: "status" });
    await h.verify(h.params);
    await h.tools.odoo_shell({ addons: [addon], code: "print(env.user)" });
    const config = "ODOO_RC=" + h.config;
    assert.deepEqual(configs, [config, config, config]);
    rmSync(h.config);
    await assert.rejects(h.tools.odoo_module({ addons: [addon], action: "status" }), /readable Odoo configuration/);
    assert.equal(configs.length, 3);
});

test("Pi tool arguments reach the runner in native form", async t => {
    const h = await addonFixture(t);
    const addon = h.repo;
    const calls = [];
    h.exec = (_cmd, args) => {
        calls.push(JSON.parse(args.at(-1)));
        return { code: 0, stdout: "OK" };
    };
    await h.tools.odoo_module({ addons: [addon], action: "status", args: null });
    await h.tools.odoo_module({ addons: [addon], action: "status", args: [] });
    await h.tools.odoo_module({ addons: [addon], action: "list", args: [] });
    await h.tools.odoo_module({ addons: [addon], action: "uninstall", args: ["--disposable=false"] });
    await h.tools.odoo_module({ addons: [addon], action: "install", args: ["--with-demo=false", "--load-language=vi_VN"] });
    await h.tools.odoo_i18n({ addons: [addon], action: "import", args: ["--language=vi", "--file=i18n/vi.po"] });
    await h.tools.odoo_db({ addons: [addon], action: "load", args: ["--archive=/tmp/QA archive.zip", "--neutralize"] });
    await h.tools.odoo_source({ addons: [addon], action: "upgrade_code", args: ["--from=19.0", "--glob=**/*.xml"] });
    await h.tools.odoo_test({ addons: [addon], selector: "tags:slow", debug: "odoo.http", visual: false });
    for (const jobs of ["2", "auto"]) {
        await h.tools.odoo_populate({ addons: [addon], action: "generate", args: ["--blueprint=loan.demo", "--seed=0", "--jobs=" + jobs] });
    }
    assert.deepEqual(calls, [
        { action: "status" },
        { action: "status" },
        { action: "list" },
        { action: "uninstall", disposable: false },
        { action: "install", with_demo: false, load_language: ["vi_VN"] },
        { action: "import", language: "vi", file: ["i18n/vi.po"] },
        { action: "load", archive: "/tmp/QA archive.zip", neutralize: true },
        { action: "upgrade_code", from: "19.0", glob: "**/*.xml" },
        { test_tags: ["slow"], debug: ["odoo.http"] },
        ...[2, "auto"].map(jobs => ({ action: "generate", blueprint: "loan.demo", seed: 0, jobs })),
    ]);
});

test("invalid calls never launch a runner or invalidate completed verification", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    h.exec = () => assert.fail("invalid calls must never launch");
    const addon = h.repo;
    await assert.rejects(h.tools.odoo_module({
        addons: [addon], action: "status", with_demo: false, skip_auto_install: false, load_language: [],
        i18n_overwrite: false, pre_upgrade_scripts: [], dry_run: false, outdated: false, disposable: false,
    }), /with_demo/);
    await assert.rejects(h.tools.odoo_module({
        addons: [addon], action: "status", args: ["--load-language=vi_VN", "--disposable=false"],
    }), /status: omit load_language, disposable/);
    await assert.rejects(h.tools.odoo_module({ addons: [addon], action: "upgrade", args: ["--with-demo=false"] }), /with_demo/);
    await assert.rejects(h.tools.odoo_populate({
        addons: [addon], action: "duplicate", args: ["--models=res.partner", "--factors=2", "--factors=3"],
    }), /one factor per model/);
    for (const args of [["--db=test_other"], ["--with-demo", "--with-demo=false"], ["--with-demo=maybe"]]) {
        await assert.rejects(h.tools.odoo_module({ addons: [addon], action: "install", args }));
    }
    await assert.rejects(h.tools.odoo_populate({
        addons: [addon], action: "generate", args: ["--blueprint=loan.demo", "--seed=0x10"],
    }), /Invalid numeric value for --seed/);
    await assert.rejects(h.tools.odoo_server({
        addons: [addon], action: "stop", args: ["--max-cron-threads=0"],
    }), /stop: omit max_cron_threads/);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a fixture change requires updated review evidence", async t => {
    const h = await addonFixture(t);
    const verify = h.exec;
    const addon = h.repo;
    const run = (tool, input) => {
        h.exec = (command, args) => {
            assert.equal(command, "env");
            assert.ok(args.some(arg => arg.endsWith("/odoo_tools/operations.py")));
            assert.equal(args.at(-4), tool);
            assert.deepEqual(JSON.parse(args.at(-3)), { addons: [addon], database: "test_repo" });
            assert.deepEqual(JSON.parse(args.at(-1)), input);
            return { code: 0, stdout: "OK" };
        };
        return h.tools[tool]({ addons: [addon], ...input });
    };
    await run("odoo_test", { selector: "TestLoan.test_read" });
    h.exec = verify;
    const result = await h.verify(h.params);
    assert.doesNotMatch(JSON.stringify(result), /odoo-bin/);
    await run("odoo_shell", { code: "env['res.partner'].create({'name': 'Fixture'})\nenv.cr.commit()" });
    await h.finish();
    assert.match(h.messages.at(-1).content, /fresh evidence/);
    h.exec = verify;
    await h.verify(h.params);
    await run("odoo_test", { selector: "TestLoan.test_read" });
    h.task.review.results[0].evidence = "TestLoan.test_read verified the partner name after upgrade.";
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("verification is bound to the addon database and active contract", async t => {
    const h = await addonFixture(t);
    h.exec = () => assert.fail("invalid scope must never start a process");
    await assert.rejects(h.tools.odoo_server({ addons: [h.repo], action: "stop" }), /No server owned/);
    await assert.rejects(h.verify({ ...h.params, database: "test_other" }), /test_repo/);
    await assert.rejects(h.verify({ addons: [h.repo], visual: true }), /database/);
    h.task.task = "Replace the task";
    writeFileSync(h.file, JSON.stringify(h.task));
    h.exec = () => ({ code: 0, stdout: "OK" });
    await h.tools.odoo_module({ addons: [h.repo], action: "install" });
    await h.finish();
    assert.match(h.messages.at(-1).content, /Restore the original contract/);
});

test("Python lint uses the pinned diff base without requiring another tool", async t => {
    const h = await addonFixture(t);
    const calls = [];
    h.exec = (_cmd, args) => {
        assert.equal(args.at(-4), "odoo_source");
        calls.push(JSON.parse(args.at(-1)));
        return { code: 0, stdout: "OK" };
    };
    for (const action of ["python-lint-diff", "python-lint-all"]) {
        await h.tools.odoo_source({ addons: [h.repo], action });
    }
    assert.deepEqual(calls, [
        { action: "python-lint-diff", base: h.task.base.commit },
        { action: "python-lint-all" },
    ]);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("JavaScript previews use the pinned base and native shell code invalidates review evidence", async t => {
    const h = await addonFixture(t);
    const addon = h.repo;
    const code = "from odoo.fields import Command\nprint(env.user)";
    await h.verify(h.params);
    const calls = [];
    h.exec = (cmd, args) => {
        assert.equal(cmd, "env");
        assert.deepEqual(JSON.parse(args.at(-3)), { addons: [addon], database: "test_repo" });
        calls.push([args.at(-4), JSON.parse(args.at(-1))]);
        return { code: 0, stdout: "OK" };
    };
    await h.tools.odoo_source({ addons: [addon], action: "lint-diff" });
    await h.tools.odoo_shell({ addons: [addon], code, user: "base.user_demo" });
    assert.deepEqual(calls, [
        ["odoo_source", { action: "lint-diff", base: h.task.base.commit }],
        ["odoo_shell", { code, user: "base.user_demo" }],
    ]);
    await h.finish();
    assert.match(h.messages.at(-1).content, /fresh evidence/);
});

test("tool errors preserve a short diagnosis and log location", async t => {
    const h = await addonFixture(t);
    h.exec = () => ({ code: 1, stderr: "suite failed (/logs/qa.log)\n" + "frame\n".repeat(2000) + "AccessError" });
    await assert.rejects(h.verify(h.params), error => {
        assert.match(error.message, /qa.log/);
        assert.match(error.message, /AccessError$/);
        return error.message.length < 1300;
    });
});

test("failed focused replay invalidates full evidence even without a source edit", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    h.exec = () => ({ code: 1, stderr: "TestLoan.test_read failed" });
    await assert.rejects(h.tools.odoo_test({ addons: [h.repo], selector: "TestLoan.test_read" }), /test_read failed/);
    await h.finish();
    assert.match(h.messages.at(-1).content, /fresh evidence/);
});

for (const multi of [false, true]) test(`the injected requirements skill reaches a bounded review with native Odoo evidence (${multi ? "two addons" : "one addon"})`, {
    skip: !process.env.PI_ODOO_E2E_WORKSPACE,
}, async t => {
    const workspace = process.env.PI_ODOO_E2E_WORKSPACE;
    const checkout = path.join(workspace, "community");
    const python = path.join(workspace, ".venv/bin/python");
    const socket = process.env.PI_ODOO_E2E_PG_SOCKET;
    assert.ok(socket?.startsWith("/tmp/"), "Use a disposable local PostgreSQL instance with a socket under /tmp");
    const requirement = "An intended QA partner remains present after upgrading the addon.";
    const skill = readFileSync(path.join(project, "skills/odoo-task-requirements/SKILL.md"), "utf8");
    const taskPrompt = injection.replace("Injected instructions", () => skill).replace("Protect confirmed loans", requirement);
    const h = await harness(t, {
        planning: true,
        taskPrompt,
        configureTask(task) {
            if (multi) task.addons = ["repo", "storage"].map(name => path.join(task.addons[0], name));
            task.task = requirement;
            task.requirements[0] = {
                id: "1", priority: "must", description: requirement, source: requirement,
                checks: ["TestUpgrade.test_partner_survives finds the committed QA partner."],
            };
            task.scope = [{ area: "tests/test_upgrade.py", guidelines: [guideline] }];
        },
    });
    const env = { ...process.env, PGHOST: socket };
    const nativeCalls = [];
    const db = spawnSync("psql", ["-XAt", "-d", "postgres", "-c", "SELECT 1 FROM pg_database WHERE datname = 'test_repo'"], {
        env, encoding: "utf8",
    });
    assert.equal(db.status, 0, db.stderr);
    assert.equal(db.stdout.trim(), "", "The end-to-end database name must be unused");
    t.after(() => execFileSync("dropdb", ["--if-exists", "test_repo"], { env }));
    h.exec = (command, args) => {
        assert.equal(command, "env");
        assert.ok(args.includes("ODOO_RC=" + h.config));
        const native = args.map(arg => arg.startsWith("PYTHONPATH=") ? "PYTHONPATH=" + checkout :
            arg === path.join(h.root, ".venv/bin/python") ? python : arg);
        // The tools must connect through odoo.conf even when libpq has no socket override.
        const toolEnv = { ...env };
        delete toolEnv.PGHOST;
        delete toolEnv.ODOO_DATA_DIR;
        const result = spawnSync(command, native, { env: toolEnv, cwd: checkout, encoding: "utf8", timeout: 120_000 });
        nativeCalls.push(native);
        return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr || result.error?.message };
    };
    const enterprise = path.join(h.root, "enterprise");
    const dependency = path.join(enterprise, "qa_dependency");
    mkdirSync(dependency, { recursive: true });
    writeFileSync(path.join(dependency, "__init__.py"), "");
    writeFileSync(path.join(dependency, "__manifest__.py"), "{'name': 'QA dependency', 'author': 'QA', 'license': 'LGPL-3'}\n");
    const files = {
        "__init__.py": "",
        "__manifest__.py": "{'name': 'Review QA', 'version': '20.0.1.0.0', 'author': 'QA', 'license': 'LGPL-3', 'depends': ['base', 'qa_dependency']}\n",
        "tests/__init__.py": "from . import test_upgrade\n",
        "tests/test_upgrade.py": [
            "from odoo.tests import tagged",
            "from odoo.tests.common import TransactionCase",
            "",
            "",
            "@tagged('post_install', '-at_install')",
            "class TestUpgrade(TransactionCase):",
            "    def test_partner_survives(self):",
            "        self.assertTrue(self.env['res.partner'].search_count([('name', '=', 'Pi review QA partner')]))",
            "",
        ].join("\n"),
    };
    if (multi) {
        const storage = {
            "__init__.py": "",
            "__manifest__.py": "{'name': 'Storage', 'author': 'QA', 'license': 'LGPL-3', 'depends': ['qa_dependency'], 'data': ['data.xml']}\n",
            "data.xml": '<odoo><record id="category" model="res.partner.category"><field name="name">QA storage</field></record></odoo>\n',
            "tests/__init__.py": "from . import test_storage\n",
            "tests/test_storage.py": [
                "from odoo.tests.common import TransactionCase",
                "",
                "",
                "class TestStorage(TransactionCase):",
                "    def test_category(self):",
                "        self.assertEqual(self.env.ref('storage.category').name, 'QA storage')",
                "",
            ].join("\n"),
        };
        files["__manifest__.py"] = files["__manifest__.py"].replace("qa_dependency", "storage");
        files["tests/test_upgrade.py"] = files["tests/test_upgrade.py"].replace(
            "('name', '=', 'Pi review QA partner')", "('category_id', 'in', self.env.ref('storage.category').ids)",
        );
        for (const file of Object.keys(files)) {
            files["repo/" + file] = files[file];
            delete files[file];
        }
        for (const [file, content] of Object.entries(storage)) files["storage/" + file] = content;
    }
    for (const [file, content] of Object.entries(files)) {
        assert.equal(await h.write(path.join(h.repo, file), content), undefined);
    }
    execFileSync("git", ["-C", h.repo, "add", "."]);
    execFileSync("git", ["-C", h.repo, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "QA fixture"]);

    const baselineLog = path.join(h.root, "baseline.log");
    writeFileSync(h.config, [
        "[options]",
        "addons_path = " + enterprise + "," + path.dirname(h.task.addons[0]),
        "db_host = " + socket,
        "db_name = pi_unrelated_db",
        "data_dir = " + path.join(h.root, "data"),
        "logfile = " + baselineLog,
        "http_enable = False",
        "limit_time_real = 120",
        "http_interface = 0.0.0.0",
        "list_db = True",
    ].join("\n") + "\n");
    const target = { addons: h.task.addons };
    const params = { ...target, database: "test_repo" };
    const status = await h.tools.odoo_module({ ...target, action: "status" });
    assert.match(status.content[0].text, /test_repo absent/);
    await h.tools.odoo_module({ ...target, action: "install" });
    if (multi) {
        await h.tools.odoo_module({ ...target, action: "upgrade" });
        const focused = await h.tools.odoo_test({ addons: [target.addons[1]], selector: "TestStorage.test_category" });
        assert.match(focused.content[0].text, /1 executed/);
    }
    // A stale rc file must not change the connection or paths after install.
    env.ODOO_ADDONS_PATH = checkout;
    env.ODOO_RC = path.join(h.root, ".odoorc");
    writeFileSync(env.ODOO_RC, "[options]\ndb_host = /nonexistent\nhttp_port = invalid\n");
    const list = await h.tools.odoo_module({ ...target, action: "list" });
    assert.match(list.content[0].text, /qa_dependency/);
    await h.finish();
    await h.emit("before_agent_start", { messageType: "custom", message: { customType: "review-gate" } });
    await h.read(reviewSkill);
    await h.read(guideline);
    await assert.rejects(h.verify(params), /TestUpgrade.test_partner_survives|suite failed/);
    const review = { ...h.review(), reviewedFiles: Object.keys(files) };
    let stopped = false;
    for (let attempt = 0; attempt < 5; attempt++) {
        review.results[0] = { id: "1", passes: false, evidence: `QA partner absent, attempt ${attempt}` };
        await h.saveReview(review);
        await h.finish();
        if (h.messages.at(-1).content.includes("Review gate stalled")) {
            stopped = true;
            break;
        }
    }
    assert.ok(stopped, "Rewriting evidence must not keep a failed review running");
    const messages = h.messages.length;
    await h.finish();
    assert.equal(h.messages.length, messages);
    assert.notEqual(h.state().status, "complete");

    await h.emit("before_agent_start", { messageType: "user", prompt: taskPrompt });
    await h.tools.odoo_shell({
        addons: target.addons.slice(-1),
        log_handler: ["odoo.sql_db:DEBUG"],
        log_level: "debug",
        code: [
            "assert env.cr.dbname == 'test_repo'",
            "assert env['ir.module.module'].search([('name', '=', 'qa_dependency')]).state == 'installed'",
            "assert 'odoo.sql_db:DEBUG' in odoo.tools.config['log_handler']",
            "assert odoo.tools.config['log_level'] == 'debug'",
            multi ? "env['res.partner'].create({'name': 'Pi review QA partner', 'category_id': [(4, env.ref('storage.category').id)]})"
                : "env['res.partner'].create({'name': 'Pi review QA partner'})",
            "env.cr.commit()",
        ].join("\n"),
    });
    await h.finish();
    await h.emit("before_agent_start", { messageType: "custom", message: { customType: "review-gate" } });
    await h.read(reviewSkill);
    await h.read(guideline);
    const result = await h.verify({ ...params, limit_time_real: 180, screenshots: "qa shots" });
    assert.match(result.content[0].text, multi ? /suite 2, repo: 1 executed, storage: 1 executed/ : /suite 1/);
    const verifyCall = nativeCalls.at(-1);
    assert.ok(verifyCall.includes("--limit-time-real=180"));
    assert.ok(verifyCall.includes("--screenshots=" + path.join(h.repo, "qa shots")));
    const reportPath = result.content[0].text.split("\n")[1];
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const testCommands = report.commands.filter(command => command.includes("--test-tags"));
    assert.ok(testCommands.length >= 2);
    assert.ok(testCommands.every(command => command.includes("--limit-time-real=180") && command.includes("--screenshots=")));
    review.results[0] = { id: "1", passes: true, evidence: "TestUpgrade.test_partner_survives passed after the populated upgrade." };
    await h.saveReview(review);
    const requests = h.messages.length;
    await h.finish();
    assert.equal(h.state().status, "complete");
    assert.equal(h.messages.length, requests);
    assert.ok(!existsSync(baselineLog), "Runs must use their per-run logs");
});

function toolBoundary(h) {
    const messages = [
        { role: "user", content: "old instructions" },
        { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: {}, id: "call" }] },
        { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "a".repeat(85000) }] },
    ];
    const contextEntries = messages.map((message, index) => ({
        sourceEntry: { type: "message", id: String(index), message }, messages: [message],
    }));
    h.ctx.model = { id: "fixture", provider: "offline", contextWindow: 524288, maxTokens: 8000 };
    h.ctx.modelRegistry = {
        streamSimple(_model, context) {
            h.summaryPrompt = JSON.stringify(context);
            return { result: async () => ({
                role: "assistant", content: [{ type: "text", text: "Checkpoint" }], stopReason: "stop", usage: {},
            }) };
        },
    };
    return { outcome: "completed", entries: [], toolResults: [messages[2]], context: { contextEntries } };
}

test("managed tool boundaries compact once without interrupting the agent or starting review", async t => {
    const h = await harness(t, { planning: true, contextTokens: 245_760 });
    const turn = toolBoundary(h);
    assert.equal(await h.emit("turn_end", turn), undefined);
    h.contextUsage.tokens++;
    for (const override of [{ outcome: "error" }, { outcome: "aborted" }, { toolResults: [] },
        { entries: [{ type: "compaction" }] }]) {
        assert.equal(await h.emit("turn_end", { ...turn, ...override }), undefined);
    }
    assert.equal(h.summaryPrompt, undefined);
    const result = await h.emit("turn_end", turn);
    assert.equal(result?.entries[0].type, "compaction", h.notices.join("; "));
    assert.equal(result.entries[0].firstKeptEntryId, "1");
    assert.equal(result.entries[0].summary, "Checkpoint");
    assert.match(h.summaryPrompt, /Never base any decision on memory/);
    assert.ok(h.summaryPrompt.includes("**Never base any decision on memory.** Check the relevant sources first."));
    assert.match(h.summaryPrompt, /at most 200 words/);
    assert.match(h.summaryPrompt, /only undocumented facts/);
    assert.match(h.summaryPrompt, /old instructions/);
    assert.doesNotMatch(h.summaryPrompt, /a{500}/);
    assert.match(result.entries[1].content, /migration_requirements.json/);
    assert.equal(result.continue, undefined);
    assert.equal(h.compactions, 0);
    assert.equal(h.messages.length, 0);
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
});

test("compaction reminds without blocking edits or weakening review protections", async t => {
    const h = await harness(t);
    writeFileSync(path.join(h.repo, "AGENTS.md"), "Workspace rules");
    await h.emit("session_compact");
    assert.match(h.messages.at(-1).content, /AGENTS.md.*migration_requirements.json/);
    const edit = target => h.emit("tool_call", { toolName: "edit", input: { path: target } });
    assert.equal(await edit(path.join(h.repo, "model.py")), undefined);
    assert.match((await edit("/virtual/unrelated.py")).reason, /Edit only/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, task: "Changed" })), /frozen/);
    assert.equal(await h.write(h.file, JSON.stringify({ ...h.task, review: h.review() })), undefined);
});

test("failed checkpoint and unknown usage leave the working turn intact", async t => {
    const h = await harness(t, { planning: true, contextTokens: null });
    const turn = toolBoundary(h);
    assert.equal(await h.emit("turn_end", turn), undefined);
    h.contextUsage.tokens = 245_761;
    h.ctx.modelRegistry.streamSimple = () => { throw new Error("offline"); };
    assert.equal(await h.emit("turn_end", turn), undefined);
    assert.match(h.notices.at(-1), /offline/);
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.emit("message_start", { message: { role: "user", content: "Ordinary prompt" } });
    assert.equal(await h.emit("turn_end", turn), undefined);
    assert.equal(h.notices.length, 1);
});

test("the gate identifies managed recovery only during a task", async t => {
    const h = await harness(t, { planning: true });
    const managed = () => {
        const policy = { managed: false };
        h.bus.emit("odoo:recovery-checkpoint", policy);
        return policy.managed;
    };
    assert.equal(managed(), true);
    await h.emit("message_start", { message: { role: "user", content: "Ordinary prompt" } });
    assert.equal(managed(), false);
});

test("native compaction includes managed instructions and the caller's focus", async t => {
    const h = await harness(t, { planning: true });
    const turn = toolBoundary(h);
    const result = await h.emit("session_before_compact", {
        reason: "manual", customInstructions: "Keep the failing selector", signal: new AbortController().signal,
        preparation: {
            firstKeptEntryId: "1", messagesToSummarize: turn.context.contextEntries[0].messages,
            turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 120000,
            fileOps: { edited: new Set(), written: new Set(), read: new Set() },
        },
    });
    assert.match(result?.compaction.summary ?? "", /Checkpoint/, h.notices.join("; "));
    assert.match(h.summaryPrompt, /Never base any decision on memory/);
    assert.match(h.summaryPrompt, /Keep the failing selector/);
});

test("reloading a compacted task does not block contract writes", async t => {
    const h = await harness(t, { planning: true });
    h.entries.push({ type: "compaction", summary: "Earlier checkpoints" });
    await h.reload();
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
});

test("a task commit triggers one checkpoint below the token threshold", async t => {
    const h = await harness(t, { planning: true });
    h.task.commitPlan = [...example.commitPlan];
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Next planned work.*Protect confirmed loans/);
    const turn = toolBoundary(h);
    const shell = () => h.emit("tool_call", { toolName: "bash", toolCallId: "shell", input: { command: "script" } });
    const git = (...args) => execFileSync("git", ["-C", h.repo, "-c", "user.name=Test",
        "-c", "user.email=test@example.invalid", ...args]);
    await shell();
    assert.equal(await h.emit("turn_end", turn), undefined);
    await shell();
    git("commit", "--allow-empty", "-qm", "First increment");
    const result = await h.emit("turn_end", turn);
    assert.equal(result?.entries[0].type, "compaction", h.notices.join("; "));
    assert.match(result.entries[1].content, /commitPlan/);
    assert.equal(await h.emit("turn_end", turn), undefined);
    h.task.commitPlan = [];
    h.task.changes.push("Verified requirement 1");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await shell();
    git("checkout", "-q", "--detach", "HEAD~1");
    assert.equal(await h.emit("turn_end", turn), undefined);
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, commitPlan: ["New work"] })), /frozen/);
});

test("the commit plan contract rejects superseded fields and requires remaining steps", async t => {
    const h = await harness(t, { planning: true });
    for (const key of ["schemaVersion", "acceptance", "planningReads", "assumptions"]) {
        assert.match(await h.write(h.file, JSON.stringify({ ...h.task, [key]: [] })), /unknown field/);
    }
    const oldScope = [{ ...h.task.scope[0], examples: [] }];
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, scope: oldScope })), /unknown field/);
    const { commitPlan, ...missing } = h.task;
    assert.match(await h.write(h.file, JSON.stringify(missing)), /missing required field "commitPlan"/);
});
