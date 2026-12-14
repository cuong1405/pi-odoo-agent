import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { injection, withTaskScope, toolsSource } from "./task-scope.mjs";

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
async function harness(t, { count = 1, contextTokens = 100, contextWindow = 1_048_576, planning = false } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "pi-review-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, "repo");
    const skills = path.join(root, "skills");
    const upstream = path.join(root, "odoo", "skills");
    const logs = path.join(root, "log");
    const file = path.join(logs, "migration_requirements.json");
    function put(target, text) {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, text);
    }
    mkdirSync(repo);
    mkdirSync(logs);
    put(path.join(skills, schemaReference), schema);
    for (const relative of [guideline, reviewSkill]) {
        put(path.join(skills, relative), `# ${relative}\nReview reference.\n`);
        put(path.join(upstream, relative), `# ${relative}\nCheckout reference.\n`);
    }
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Review Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Base"]);
    const task = structuredClone(example);
    task.requirements = Array.from({ length: count }, (_, index) => ({ ...example.requirements[0], id: String(index + 1) }));
    task.base.commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const h = { root, repo, skills, upstream, file, task, messages: [], notices: [], entries: [], decisions: [], compactions: 0,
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
            (h.tools ??= {})[tool.name] = params => tool.execute("check", params, undefined, undefined, ctx);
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
    h.entries.push({ type: "message", message: { role: "user", content: injection } });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.equal(await h.write(file, JSON.stringify(task)), undefined);
    if (planning) return h;
    await h.write(path.join(repo, "models/loan.py"), "# Migration fixture\n");
    await h.finish();
    assert.match(h.messages.at(-1).content, /review your own work first/, "Starting an edited task must request a review before accepting evidence");
    await h.read(reviewSkill);
    return h;
}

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

for (const contextTokens of [60_000, 150_000, 245_760]) {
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
    const h = await harness(t, { contextTokens: 111_616, contextWindow: 128_000 });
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

test("changing the outstanding problems resets the stall counter", async t => {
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
    h.params = { addon: h.repo, database: "test_repo" };
    h.report = { module: "repo", checks: ["passed"], log: "/logs/qa.json", commands: ["odoo-bin -u repo"], screenshots: [] };
    h.exec = (cmd, args) => {
        assert.equal(cmd, "env");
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

test("one follow-up covers the final run, any images and the last evidence save", async t => {
    const h = await addonFixture(t);
    await h.finish();
    const steps = nextSteps(h);
    assert.equal(steps.length, 3);
    assert.match(steps[0], /^1\. Run odoo_verify .*database=test_repo/);
    assert.match(steps[1], /^2\. Inspect any returned screenshots with describe_screenshot/);
    assert.match(steps[2], /^3\. After verification passes .*save review\.results last/);
    await h.emit("session_compact");
    assert.deepEqual(nextSteps(h), steps);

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
    assert.match(steps[1], /^2\. Run odoo_verify/);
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
    assert.match(steps.at(-3), /If fixes change code or fixtures, rerun full odoo_verify/);
    assert.match(steps.at(-2), /describe_screenshot/);
    assert.match(steps.at(-1), /save review\.results last/);

    // Correcting a verdict without changing the code leaves the verified run valid.
    h.task.review.results[0].passes = true;
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a green JSON review and static checks cannot substitute for the final suite", async t => {
    const h = await addonFixture(t);
    await h.verify({ addon: h.repo });
    await h.emit("session_compact");
    assert.match(h.messages.at(-1).content, /context was compacted/);
    assert.match(h.messages.at(-1).content, /Run odoo_verify/);
    assert.doesNotMatch(h.messages.at(-1).content, /Try to finish/);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Run odoo_verify/);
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
    for (const database of ["pouet", "test_a,pouet", "test_a --dev=all", ""]) {
        await assert.rejects(h.verify({ addon: h.repo, database }), /test_\*/);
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
            assert.match(steps[0], /Diagnose .*Run odoo_verify/);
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
    assert.match(h.messages.at(-1).content, /already recorded.*Save review.results/);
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
    assert.match(steps.join("\n"), /Every MUST must pass.*F1.*AccessError not raised.*Run odoo_verify.*describe_screenshot.*save review\.results last/s);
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

test("voluntary verification uses only working changes and never submits task evidence", async t => {
    const h = await addonFixture(t);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Check the working tree" });
    const head = execFileSync("git", ["-C", h.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    assert.notEqual(head, h.task.base.commit);
    await assert.rejects(h.verify({ addon: h.repo }), /No changed addon/);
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
    assert.match(h.messages.at(-1).content, /Run odoo_verify/);
});

test("only the full verifier submits evidence and a fixture change revokes it", async t => {
    const h = await addonFixture(t);
    const verify = h.exec;
    const addon = h.repo;
    const run = (tool, input) => {
        h.exec = (command, args) => {
            assert.equal(command, "env");
            assert.ok(args.some(arg => arg.endsWith("/odoo_tools/operations.py")));
            assert.equal(args.at(-5), tool);
            assert.equal(args.at(-4), addon);
            assert.deepEqual(JSON.parse(args.at(-1)), input);
            return { code: 0, stdout: "OK" };
        };
        return h.tools[tool]({ addon, ...input });
    };
    await run("odoo_test", { selector: "TestLoan.test_read" });
    await h.finish();
    assert.match(h.messages.at(-1).content, /Run odoo_verify/);
    h.exec = verify;
    const result = await h.verify(h.params);
    assert.doesNotMatch(JSON.stringify(result), /odoo-bin/);
    await run("odoo_shell", { action: "create", model: "res.partner", values: { name: "Fixture" } });
    await h.saveReview(h.task.review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Run odoo_verify/);
    h.exec = verify;
    await h.verify(h.params);
    await run("odoo_test", { selector: "TestLoan.test_read" });
    await run("odoo_shell", { action: "read", model: "res.partner", fields: ["name"] });
    h.task.review.results[0].evidence = "Read the partner name after upgrade.";
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("verification is bound to the addon database and active contract", async t => {
    const h = await addonFixture(t);
    h.exec = () => assert.fail("invalid scope must never start a process");
    await assert.rejects(h.verify({ ...h.params, database: "test_other" }), /test_repo/);
    await assert.rejects(h.verify({ addon: h.repo, visual: true }), /database/);
    h.task.task = "Replace the task";
    writeFileSync(h.file, JSON.stringify(h.task));
    await assert.rejects(h.tools.odoo_module({ addon: h.repo, action: "install" }), /original contract/);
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
    await assert.rejects(h.tools.odoo_test({ addon: h.repo, selector: "TestLoan.test_read" }), /test_read failed/);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Run odoo_verify/);
});
