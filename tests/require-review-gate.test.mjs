import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ai, agent, typebox, injection, withTaskScope, toolsSource, validateToolArguments } from "./task-scope.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const schema = readFileSync(path.join(project, "skills/odoo-task-requirements/requirements.schema.json"), "utf8");
const example = JSON.parse(readFileSync(path.join(project, "skills/odoo-task-requirements/requirements.example.json"), "utf8"));
const extensionUrl = new URL("../extensions/require-review-gate.ts", import.meta.url);
const guidelineSource = withTaskScope(stripTypeScriptTypes(readFileSync(path.join(project, "extensions/odoo_tools/guidelines.ts"), "utf8")))
    .replace("process.env.PI_SKILLS_DIR", JSON.stringify(path.join(project, "skills")));
const source = withTaskScope(stripTypeScriptTypes(readFileSync(extensionUrl, "utf8")))
    .replace('"./odoo_tools/guidelines.ts"', '"data:text/javascript;base64,' + Buffer.from(guidelineSource).toString("base64") + '"')
    .replace(/import \{ createEditTool.*from "@earendil-works\/pi-coding-agent";/, `
        const createEditTool = (_cwd, { operations }) => ({
            async execute(_id, { path, edits }) {
                let text = (await operations.readFile(path)).toString();
                for (const { oldText, newText } of edits) text = text.replace(oldText, newText);
                await operations.writeFile(path, text);
            },
        });
    `)
    .replace('"typebox"', JSON.stringify(typebox))
    .replaceAll("import.meta.url", JSON.stringify(extensionUrl.href));
const architecture = "odoo-guidelines/guidelines/architecture.md#put-code-in-the-module-that-owns-its-concern";
const pythonRules = [
    "odoo-guidelines/guidelines/module_structure.md#module-structure-and-file-naming",
    architecture,
    "odoo-guidelines/guidelines/python.md#imports",
    "odoo-guidelines/guidelines/python.md#naming-and-model-layout",
];
const testRule = "odoo-guidelines/guidelines/tests.md#tests";
const viewRule = "odoo-guidelines/guidelines/xml.md#views-actions-and-data-records";
const controllerRule = "odoo-guidelines/guidelines/controllers.md#controllers";
example.requirements[0].scope[0].guidelines = [...pythonRules, "odoo-guidelines/guidelines/orm.md#methods-and-extension-points"];
const guideline = "odoo-guidelines/guidelines/orm.md";
const reviewSkill = "odoo-review/SKILL.md";
const reviewText = readFileSync(path.join(project, "skills", reviewSkill), "utf8").trim();
const schemaReference = "odoo-task-requirements/requirements.schema.json";
function failReview(review, index = 0, evidence) {
    const verdict = review.results.verdicts[index];
    verdict.passes = false;
    if (evidence) verdict.evidence = evidence;
    review.results.findings.push({
        ids: [verdict.id], file: "models/loan.py", line: 42, defect: "Write allowed",
        scenario: "Portal user edits a loan", fix: "Check access before write",
        guideline: "judgement", revision: "diff",
    });
}

async function harness(t, {
    count = 1, contextTokens = 100, contextWindow = 1_048_576, planning = false, taskPrompt = injection,
    configureTask, beforeContract = false, managed = false,
} = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "pi-review-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, "repo");
    const skills = path.join(root, "skills");
    const upstream = path.join(root, "community", "skills");
    const logs = path.join(root, "log");
    let file = path.join(logs, "migration_requirements.json");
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
        put(path.join(skills, relative), relative === reviewSkill ? reviewText : `# ${relative}\nReview reference.\n`);
        put(path.join(upstream, relative), `# ${relative}\nCheckout reference.\n`);
    }
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Review Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Base"]);
    const task = structuredClone(example);
    task.addons = [repo];
    task.requirements = Array.from({ length: count }, (_, index) => ({ ...structuredClone(example.requirements[0]), id: String(index + 1) }));
    task.base.commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    configureTask?.(task);
    if (task.addons.length > 1) {
        for (const row of task.requirements) for (const item of row.scope) item.area = path.basename(task.addons[0]) + "/" + item.area;
    }
    const h = { root, repo, skills, upstream, file, config, task, messages: [], notices: [], entries: [], decisions: [], compactions: 0,
        contextUsage: { tokens: contextTokens, contextWindow },
    };
    // Scratch paths are intentionally excluded from code-edit tracking. Restore the edited
    // repository as a real resumed session would, while keeping all fixtures in /tmp.
    h.entries.push({ type: "custom", customType: "review-gate-state", data: {
        codeEdited: true, requirementsTouched: true, editedDirs: [repo], task: { status: "open" },
    } });
    // Exercise upgrades of existing single-file tasks as well as new workspaces.
    if (!managed) h.entries[0].data.plan = { file, addons: task.addons, digest: "old" };
    const previous = {};
    for (const [key, value] of Object.entries({ PI_ODOO_TASKS_DIR: path.join(root, "tasks"), ODOO_LOG_DIR: logs, PI_SKILLS_DIR: skills, ODOO_SKILLS_DIR: upstream })) {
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
            (h.definitions ??= {})[tool.name] = tool;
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
        sessionManager: { getBranch: () => h.entries, getSessionId: () => "test-session", getHeader: () => ({}) },
        getContextUsage: () => h.contextUsage,
        ui: { notify: message => h.notices.push(message) },
        compact: () => { h.compactions++; },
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
    h.scriptPlan = async (next, isError = false, target = file) => {
        const script = path.join(root, "update_contract.mjs");
        put(script, 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], process.argv[3]);');
        const event = { toolName: "bash", toolCallId: `script-${++call}`, input: { command: `node ${script}` } };
        assert.equal(await h.emit("tool_call", event), undefined);
        execFileSync(process.execPath, [script, target, JSON.stringify(next)]);
        return h.emit("tool_result", { ...event, isError });
    };
    h.saveReview = async review => {
        if (managed) return h.write(path.join(h.dir, "review.json"), JSON.stringify(review));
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
    h.finish = async (outcome = "completed", reply, pendingMessages = []) => {
        if (reply === undefined && h.entries.findLast(e => e.customType === "review-gate-state")?.data.planning)
            await h.tools.odoo_confirm_plan({});
        reply ??= "Done.";
        const assistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] };
        const context = { contextMessages: [assistant], pendingMessages };
        const decision = await h.emit("agent_before_settle", { outcome, entries: [], context });
        h.decisions.push(decision);
        if (decision?.continue) h.messages.push(...decision.entries.filter(entry => entry.type === "custom_message"));
        else await h.emit("agent_settled", { aborted: outcome !== "completed" });
        return decision;
    };
    h.rejectDraft = async draft => {
        assert.equal(await h.write(h.file, JSON.stringify(draft)), undefined);
        const result = await h.finish();
        const text = result?.entries.at(-1)?.content ?? h.notices.at(-1);
        assert.match(text, /PLAN_REJECTED/);
        return text;
    };
    h.reload = async (resume = true) => {
        delete h.verify;
        h.tools = {};
        h.definitions = {};
        load();
        await h.emit("session_start");
        if (resume) await h.emit("before_agent_start", { messageType: "custom", message: { customType: "review-gate" } });
    };
    h.turn = async (text = "", toolResults = []) => {
        const decision = await h.emit("turn_end", { outcome: "completed", entries: [], toolResults,
            message: { role: "assistant", content: [{ type: "text", text }] } });
        if (decision) h.messages.push(...decision.entries.filter(e => e.type === "custom_message"));
        return decision;
    };
    h.commit = () => {
        execFileSync("git", ["-C", h.repo, "add", "."]);
        execFileSync("git", ["-C", h.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "[IMP] repo: verify loan"]);
    };
    h.implement = async () => {
        await h.finish();
        let step;
        for (const row of task.requirements) {
            step = await h.turn("Handoff: fixture outcome " + row.id);
        }
        task.changes = JSON.parse(readFileSync(file)).changes;
        return step;
    };
    h.state = () => h.entries.at(-1)?.data.task;
    h.review = () => ({
        results: {
            verdicts: task.requirements.map(({ id }) => ({ id, passes: true, evidence: "Observed fixture check" })),
            findings: [],
            guidelinesRead: [guideline + "#recordsets"],
        },
    });
    await h.emit("session_start");
    h.entries.push({ type: "message", message: { role: "user", content: taskPrompt } });
    await h.emit("before_agent_start", { messageType: "user", prompt: taskPrompt });
    if (managed) {
        h.dir = path.join(root, "tasks", h.entries.at(-1).data.id);
        h.file = file = path.join(h.dir, "requirements.json");
        h.draft = path.join(h.dir, "draft.json");
        h.scriptRevision = next => h.scriptPlan(next, false, h.draft);
    }
    if (beforeContract) return h;
    assert.equal(await h.write(file, JSON.stringify(task)), undefined);
    if (planning) return h;
    await h.implement();
    await h.write(path.join(repo, "models/loan.py"), "# Migration fixture\n");
    assert.match(h.messages.at(-1).content, /Follow the system review instructions/, "Starting an edited task must request a review before accepting evidence");
    return h;
}

test("planning survives steering, failed saves and reload until the contract is dispatched", async t => {
    const h = await harness(t, { managed: true, beforeContract: true });
    const { getCurrentSystemPrompt } = await import(new URL("./utils/transcript.js", ai));
    const planningPrompt = async () => {
        const messages = [{ role: "system", timestamp: 1, content: "", sections: { project_context: "AGENTS.md workspace" } }];
        const rendered = getCurrentSystemPrompt((await h.emit("context_with_system", { messages })).messages);
        assert.match(rendered, /^Odoo planning/);
        const rules = rendered.split("odoo-guidelines/SKILL.md")[0];
        assert.match(rules, /Edit ONLY the contract draft/);
        assert.match(rules, /Every plan and revision: audit every requirement, including completed ones.*unchanged code and tests/);
        assert.match(rules, /NEVER invent behavior or target coverage/);
        assert.match(rules, /file and exact symbol, XML ID or assertion/);
        assert.match(rules, /Remove: .*dead code.*overlapping tests\.\nRewrite: .*smallest compliant replacement\.\nAdd: .*minimum addition/);
        assert.match(rules, /verify removal and retained behavior/);
        assert.match(rules, /Draft: \/.*json/);
        assert.match(rendered, /NEVER implement[\s\S]*Reread the saved contract[\s\S]*call odoo_confirm_plan and end the turn/);
        assert.equal(rendered.match(/\| Guideline \| Read it when/g).length, 2);
        assert.ok(rendered.indexOf("odoo-web-guidelines/SKILL.md") < rendered.indexOf("AGENTS.md workspace"));
        assert.doesNotMatch(rendered, /Routes are methods/);
    };
    await planningPrompt();
    const call = (toolName, input) => h.emit("tool_call", { toolName, input });
    const blocked = async (name, input) => assert.equal((await call(name, input))?.block, true, name);
    const addon = path.join(h.repo, "hooks.py");
    const steering = { role: "user", content: "Read AGENTS.md as well" };
    await blocked("write", { path: addon, content: "pass" });
    h.entries.push({ type: "message", message: steering });
    await h.emit("message_start", { message: steering });
    assert.equal(await call("read", { path: addon }), undefined);
    for (const command of [
        "git -C /repo status --short --branch; git -C /repo show -s --format='%H %s' HEAD",
        "ls -t log/*focused* | head -5",
        "rg -n 'def (index|change_lang|sitemap)' community/addons/website -g '*.py' | head -40",
    ]) {
        assert.equal(await call("bash", { command }), undefined, command);
    }
    await blocked("edit", { path: addon });
    await blocked("write", { path: path.join(h.root, "scratch.py"), content: "pass" });
    assert.equal(await call("odoo_source", { action: "python-lint-diff" }), undefined);
    assert.equal(await call("odoo_shell", { code: "print(env.user.id)" }), undefined);
    await blocked("odoo_verify", {});
    assert.equal(await h.write(h.file, '{"base_commit":"HEAD"}'), undefined);
    await h.write(h.file, JSON.stringify(h.task), true);
    await h.finish("aborted");
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Continue" });
    await planningPrompt();
    await blocked("edit", { path: addon });
    const link = path.join(path.dirname(h.file), "linked_requirements.json");
    symlinkSync(addon, link);
    await blocked("write", { path: link, content: JSON.stringify(h.task) });
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await blocked("write", { path: addon, content: "pass" });
    assert.equal(await h.turn("", [{}]), undefined);
    await planningPrompt();
    assert.match((await h.finish()).entries[1].content, /Requirement #1/);
    assert.equal(await h.write(addon, "pass"), undefined);
});

test("planning accepts multiple edits and dispatches only the final scope at settlement", async t => {
    const h = await harness(t, { managed: true, planning: true });
    assert.equal(await h.turn("", [{}]), undefined);
    assert.equal(await h.editPlan("models/library_loan.py", "controllers/main.py"), undefined);
    assert.equal(await h.turn("", [{}]), undefined);
    assert.equal(await h.editPlan(pythonRules[2], controllerRule), undefined);
    assert.equal(await h.turn("Plan ready"), undefined);
    await h.emit("session_compact");
    assert.match(h.messages.at(-1).content, /Odoo planning only[\s\S]*call odoo_confirm_plan and end the turn/);
    assert.equal(await h.finish("aborted"), undefined);
    await h.reload();
    assert.equal(await h.turn("", [{}]), undefined);
    const step = await h.finish();
    assert.match(step.entries[1].content, /controllers\/main.py/);
    const result = await h.emit("context_with_system", { messages: [] });
    assert.ok(result.messages[0].sections.odoo_assignment.includes(controllerRule));
    assert.equal(await h.finish(), undefined);
});

test("clarifications after a valid save keep planning active until explicit completion", async t => {
    const h = await harness(t, { managed: true, planning: true });
    for (const reply of ["Which roles can edit?", "Please confirm the roles.", "The draft is ready.", ""]) {
        assert.equal(await h.finish("completed", reply), undefined);
    }
    const answer = { role: "user", content: "Only managers" };
    await h.tools.odoo_confirm_plan({});
    assert.equal(await h.finish("completed", "Done.", [answer]), undefined);
    assert.equal(await h.finish("completed", "Done."), undefined);
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: answer.content });
    const prompt = await h.emit("context_with_system", { messages: [] });
    assert.match(prompt.messages[0].sections.odoo_assignment, /Ask the user and STOP/);
    assert.match(await h.write(path.join(h.repo, "models/loan.py"), "pass"), /Odoo planning only/);
    assert.equal(await h.editPlan("Portal users cannot edit", "Only managers can edit"), undefined);
    await h.tools.odoo_confirm_plan({});
    const step = await h.finish("completed", "Contract verified.");
    assert.match(step.entries[1].content, /Only managers can edit/);
});

test("confirmation is bound to one turn and one draft revision", async t => {
    const h = await harness(t, { managed: true, planning: true });
    await h.tools.odoo_confirm_plan({});
    await h.editPlan("Portal users cannot edit", "Only managers can edit");
    const retry = await h.finish("completed", "");
    assert.match(retry.entries.at(-1).content, /Draft changed after confirmation/);
    await h.tools.odoo_confirm_plan({});
    assert.equal(await h.finish("aborted", ""), undefined);
    assert.equal(await h.finish("completed", "Done."), undefined);
    await h.tools.odoo_confirm_plan({});
    assert.match((await h.finish("completed", "")).entries[1].content, /Only managers can edit/);
    await assert.rejects(h.tools.odoo_confirm_plan({}), /Requires active planning/);
});

test("final disk contents win after Bash, including across reload", async t => {
    const h = await harness(t, { planning: true, managed: true });
    const updated = structuredClone(h.task);
    updated.requirements[0].description = "Open Bảng điểm";
    await h.scriptPlan(updated);
    await h.reload();
    assert.equal(h.entries.at(-1).data.plan, undefined);
    assert.match((await h.finish()).entries.at(-1).content, /Bảng điểm/);
    const state = h.entries.at(-1).data;
    assert.equal(state.plan.file, h.file);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), updated);
    assert.equal(existsSync(path.join(h.dir, "revisions")), false);
    assert.match(await h.write(h.file, "{}"), /locked/);
});

test("invalid drafts retry automatically and stop after three identical failures", async t => {
    const h = await harness(t, { beforeContract: true, managed: true });
    assert.match((await h.finish()).entries[0].content, /PLAN_REJECTED.*Missing file/s);
    assert.equal(await h.write(h.file, "{"), undefined);
    for (let i = 0; i < 2; i++) {
        const decision = await h.finish();
        assert.equal(decision.continue, true);
        assert.match(decision.entries[0].content, /PLAN_REJECTED.*Repair the draft/s);
    }
    await h.reload();
    assert.equal(await h.finish(), undefined);
    assert.match(h.notices.at(-1), /Three identical/);
    assert.equal(h.entries.at(-1).data.planning, true);
    await h.scriptPlan(h.task);
    assert.equal((await h.finish()).entries[1].customType, "task-resume");
});

test("review requires independent mapping before recording verdicts and allows optional follow-up", async t => {
    const h = await harness(t);
    const request = h.messages.at(-1).content;
    assert.ok(request.includes(`Read AGENTS.md and the full contract at ${h.file}`));
    const stale = [{ role: "system", content: "", sections: { odoo_assignment: "old tables", preamble: "Pi" } }];
    const review = await h.emit("context_with_system", { messages: stale });
    assert.equal(review.messages[0].sections.preamble, undefined);
    assert.ok(review.messages[0].sections.odoo_assignment.includes(reviewText));
    assert.doesNotMatch(review.messages[0].sections.odoo_assignment, /old tables|\| Guideline \| Read it when/);
    const instructions = review.messages[0].sections.odoo_assignment;
    assert.match(instructions, /^Odoo review\..*NEVER fix code/);
    assert.match(instructions, /skip stable policy and upstream sibling checks/);
    assert.match(instructions, /Scope → Map → Read → Rules pass → Merits pass → Report/);
    assert.match(instructions, /Contract scopes and prior reviews NEVER count/);
    assert.match(instructions, /AFTER both passes/);
    assert.match(instructions, /findings: .*defect, scenario, fix, guideline, revision/);
    assert.match(instructions, /guidelinesRead: .*EVERY section/);
    assert.match(instructions, /Contract file: write ONLY review.results.*One verdict per ID.*observable evidence/);
    assert.match(instructions, /ANY failed ID.*NEVER claim completion/);
    assert.doesNotMatch(request, /odoo_verify|review\.results/);
    await h.saveReview({ results: h.review().results });
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("legacy guideline and finding metadata do not drive review continuations", async t => {
    const h = await harness(t);
    await h.saveReview({ ...h.review(), guidelinesRead: [guideline], findings: [{ status: "open" }] });
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("shared defects reach each affected ID with the proposed fix and revision", async t => {
    const h = await harness(t, { count: 3, planning: true });
    await h.implement();
    const report = h.review();
    failReview(report);
    const { verdicts, findings, guidelinesRead } = report.results;
    verdicts[2].passes = false;
    Object.assign(findings[0], { ids: ["3", "1"], guideline: guidelinesRead[0], revision: "abcdef1" });
    findings.push({ ...findings[0], ids: ["1"], line: 55, revision: "diff", guideline: "judgement",
        defect: "A second defect surfaced in odoo_verify.", scenario: "Bulk edit\nTwo loans", fix: "Check both loans." });
    guidelinesRead.push("odoo-guidelines/guidelines/tests.md#tests");
    await h.saveReview(report);
    const first = await h.finish();
    await h.reload();
    const third = await h.turn("Handoff: shared check fixed");
    for (const [step, id] of [[first, "1"], [third, "3"]]) {
        const prompt = step.entries[1].content;
        assert.ok(prompt.includes("Requirement #" + id));
        assert.ok(prompt.includes(`Finding 1 of ${id === "1" ? 2 : 1} (affected IDs: 3, 1)`));
        assert.ok(prompt.includes("Location: models/loan.py:42 (revision: abcdef1)"));
        assert.ok(prompt.includes("Guideline: " + guidelinesRead[0]));
        assert.ok(prompt.includes("Defect: Write allowed\nScenario: Portal user edits a loan\nProposed fix: Check access before write"));
        if (id === "1") {
            assert.ok(prompt.includes("Finding 2 of 2 (affected IDs: 1)"));
            assert.ok(prompt.includes("Location: models/loan.py:55 (revision: diff)\nGuideline: judgement"));
            assert.ok(prompt.includes("Defect: A second defect surfaced in odoo_verify.\nScenario: Bulk edit\nTwo loans\nProposed fix: Check both loans."));
        } else {
            assert.doesNotMatch(prompt, /Finding 2|second defect|Two loans|Check both loans/);
        }
        assert.doesNotMatch(prompt, /tests.md#tests/);
    }
});

test("review test blocks identify malformed sections and conflicting finding IDs", async t => {
    const h = await harness(t, { count: 2 });
    const report = h.review();
    failReview(report);
    report.results.guidelinesRead.push("odoo-review/SKILL.md");
    report.results.findings[0].ids.push("2");
    await h.saveReview(report);
    const call = toolName => h.emit("tool_call", { toolName, input: {} });
    assert.match((await call("odoo_verify")).reason, /guidelinesRead\/1.*section anchor/);
    report.results.guidelinesRead.pop();
    await h.saveReview(report);
    assert.match((await call("odoo_verify")).reason, /findings\[0\].*2 passes/);
    report.results.findings[0].ids.pop();
    await h.saveReview(report);
    assert.equal(await call("odoo_verify"), undefined);
});

test("incomplete reports and contradictory verdicts cannot unlock review tests", async t => {
    const h = await harness(t);
    const report = h.review();
    failReview(report);
    const { findings: [finding], verdicts } = report.results;
    const verify = () => h.emit("tool_call", { toolName: "odoo_verify", input: {} });
    for (const patch of [
        { findings: [] }, { guidelinesRead: [] }, { guidelinesRead: [guideline] }, { guidelinesRead: ["a.md#x", "a.md#x"] },
        { verdicts: h.review().results.verdicts },
        ...[{ line: 0 }, { line: 1.5 }, { line: "3" }, { ids: ["unknown"] }, { ids: ["1", "1"] },
            { fix: " " }, { scenario: undefined }, { defect: "" }, { file: "" },
            { revision: "HEAD" }, { guideline: "unread" }].map(fields => ({ findings: [{ ...finding, ...fields }] })),
    ]) {
        await h.saveReview({ results: { ...report.results, ...patch } });
        assert.equal((await verify()).block, true, JSON.stringify(patch));
    }
    await h.saveReview({ results: verdicts });
    assert.equal((await verify()).block, true);
    await h.saveReview(report);
    assert.equal(await verify(), undefined);
});

test("an old correction queue can finish but its array cannot pass the next review", async t => {
    const h = await harness(t, { count: 2, planning: true });
    await h.implement();
    const review = h.review();
    failReview(review);
    failReview(review, 1, "Legacy portal defect");
    await h.saveReview(review);
    await h.finish();
    const legacy = review.results.verdicts;
    h.entries.at(-1).data.work.findings = legacy;
    h.task.review = { results: legacy };
    writeFileSync(h.file, JSON.stringify(h.task));
    await h.reload();
    const second = await h.turn("Handoff: first corrected");
    assert.match(second.entries[1].content, /Legacy portal defect/);
    assert.equal((await h.turn("Handoff: second corrected")).entries[1].customType, "review-gate");
    await h.finish();
    assert.notEqual(h.state().status, "complete");
    h.task.changes = JSON.parse(readFileSync(h.file)).changes;
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("each result needs a known unique ID and nonblank evidence", async t => {
    const h = await harness(t);
    const [result] = h.review().results.verdicts;
    for (const results of [[], [result, result], [result, { ...result, id: "unknown" }], [{ ...result, evidence: " " }]]) {
        await h.saveReview({ results: { ...h.review().results, verdicts: results } });
        await h.finish();
        assert.notEqual(h.state().status, "complete");
    }
});

test("repeated failed correction rounds stop even when the evidence changes", async t => {
    const h = await addonFixture(t);
    for (let i = 0; i < 4; i++) {
        const review = h.review();
        failReview(review, 0, "Failure " + i);
        await h.saveReview(review);
        await h.finish();
        if (i < 3) {
            assert.match(h.messages.at(-1).content, /Observed failure/);
            await h.turn("Handoff: fixture denied the edit");
        }
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/);
    assert.notEqual(h.state().status, "complete");
});

test("a different failure on the same requirement gets three corrections across reload", async t => {
    const h = await harness(t, { managed: true, planning: true });
    await h.implement();
    for (let round = 0; round < 7; round++) {
        const review = h.review();
        failReview(review, 0, `Run ${round}`);
        const finding = review.results.findings[0];
        finding.line += round;
        finding.scenario = `Portal user id=${100 + round} edits a loan`;
        if (round >= 3) finding.defect = "No denial message";
        await h.saveReview(review);
        await h.finish();
        if (round === 6) break;
        assert.equal(h.messages.at(-1).customType, "task-resume");
        if (round === 4) await h.reload();
        await h.turn("Handoff: corrected portal response");
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/);
});

test("a persistent finding does not block a new scenario and resolved failures lose their streak", async t => {
    const h = await harness(t, { managed: true, planning: true });
    await h.implement();
    for (const [round, scenarios] of [["edit"], ["edit"], ["edit"], ["edit", "create"], ["create"], ["edit"]].entries()) {
        const review = h.review();
        failReview(review, 0, `Run ${round}`);
        review.results.findings = scenarios.map(scenario => ({ ...review.results.findings[0], scenario }));
        await h.saveReview(review);
        await h.finish();
        assert.equal(h.messages.at(-1).customType, "task-resume");
        await h.turn("Handoff: corrected portal response");
    }
});

test("malformed verdicts stay in review even when blockers alternate", async t => {
    const h = await harness(t);
    for (let i = 0; i < 7; i++) {
        await h.saveReview({ results: { ...h.review().results, verdicts: i % 2 ? [] : [...h.review().results.verdicts, ...h.review().results.verdicts] } });
        await h.finish();
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/);
});

test("unmet MUSTs block without a file inventory", async t => {
    const h = await harness(t);
    await h.read(guideline);
    const review = h.review();
    failReview(review);
    review.reviewedFiles = [];
    await h.saveReview(review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Observed failure/);
    assert.doesNotMatch(h.messages.at(-1).content, /missing 1 changed file/);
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

test("reload starts review with the full skill and requires a fresh save", async t => {
    const h = await harness(t);
    await h.saveReview(h.review());
    await h.reload();
    await h.finish();
    const projected = await h.emit("context_with_system", { messages: [] });
    assert.ok(projected.messages[0].sections.odoo_assignment.includes(reviewText));
    await h.finish();
    assert.match(h.messages.at(-1).content, /Save fresh review.results/);
    assert.notEqual(h.state().status, "complete");
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("a malformed review remains repairable after reload", async t => {
    const h = await harness(t);
    const review = h.review();
    delete review.results;
    await h.saveReview(review);
    await h.reload();
    await h.finish();
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete", "Invalid old review metadata must not make session recovery impossible");
});

for (const contextTokens of [245_760, 245_761, 524_287]) {
    test(`review starts and continues without compaction at ${contextTokens} tokens`, async t => {
        const h = await harness(t, { contextTokens, contextWindow: 524_288 });
        assert.equal(h.compactions, 0);
        await h.finish();
        assert.match(h.messages.at(-1).content, /Resume the requested odoo-review/);
        assert.equal(h.compactions, 0);
        await h.read(guideline);
        await h.saveReview(h.review());
        await h.finish();
        assert.equal(h.state().status, "complete");
    });
}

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
    delete review.results;
    for (let attempt = 0; attempt < 3; attempt++) {
        await h.saveReview(review);
        await h.finish();
    }
    for (let attempt = 0; attempt < 3; attempt++) {
        await h.saveReview({ results: [] });
        await h.finish();
    }
    assert.equal(h.notices.length, 0, "Repairing invalid metadata changes the problem and must allow time for the next recovery step");
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("failed code writes cannot prevent a stalled-review exit", async t => {
    const h = await harness(t);
    for (let attempt = 0; attempt < 6; attempt++) {
        await h.saveReview({ results: [] });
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
    h.commit();
    await h.saveReview({ ...h.review(), reviewedFiles: ["__manifest__.py", "models/loan.py"] });
    h.params = { addons: [h.repo] };
    h.report = { module: "repo", checks: ["passed"], log: "/logs/qa.json", commands: ["odoo-bin -u repo"], screenshots: [] };
    h.exec = (cmd, args) => {
        assert.equal(cmd, "env");
        if (args.at(-4) === "odoo_source") {
            assert.equal(JSON.parse(args.at(-1)).action, "check-diff");
            return { code: 0, stdout: "Static checks passed" };
        }
        assert.equal(args.at(-4), "odoo_verify");
        assert.equal(JSON.parse(args.at(-1)).base, h.task.base.commit);
        assert.deepEqual(JSON.parse(args.at(-3)), { ...h.params, database: "test_repo" });
        assert.ok(args.some(arg => arg.endsWith("/odoo_tools/operations.py")));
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
    assert.equal(steps.length, 1);
    assert.notEqual(h.state().status, "complete");
});

test("a passing suite cannot override a failed requirement", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    failReview(h.task.review);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Observed failure/);
    await h.turn("Handoff: user was denied");
    h.task.review = h.review();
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

test("verification reports errors directly and invalid databases never launch", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    let calls = 0;
    h.exec = () => { calls++; return { code: 1, stderr: "Test file never imported" }; };
    for (const database of ["non_task_db", "test_a,non_task_db", "test_a --dev=all", ""]) {
        await assert.rejects(h.verify({ addons: [h.repo], database }), /database/);
    }
    assert.equal(calls, 0);
    await assert.rejects(h.verify(h.params), /never imported/);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

for (const scenario of ["no PNG", "uninspected PNG", "vision provider unavailable"]) {
    test(`browser evidence can pass review with ${scenario}`, async t => {
        const h = await addonFixture(t);
        h.report.checks = ["suite 1", "visual 1"];
        if (scenario !== "no PNG") h.report.screenshots = ["/tmp/form.png"];
        await h.verify({ ...h.params, visual: true });
        if (scenario === "vision provider unavailable") {
            await h.emit("tool_result", {
                toolName: "describe_screenshot", input: { path: "/tmp/form.png" }, isError: true,
                content: [{ type: "text", text: "503: vision unavailable" }],
            });
        }
        h.task.review.results.verdicts[0].evidence = "Portal user attempted to save a confirmed loan. Access denied and reload showed unchanged values.";
        await h.saveReview(h.task.review);
        await h.finish();
        assert.equal(h.state().status, "complete");
    });
}

test("changing screenshot names cannot reset retries for a failed UI requirement", async t => {
    const h = await addonFixture(t);
    failReview(h.task.review);
    for (let i = 0; i < 4; i++) {
        if (i) await h.turn("Handoff: user was denied");
        h.report.screenshots = [`/tmp/form_${i}.png`];
        await h.saveReview(h.task.review);
        await h.verify({ ...h.params, visual: true });
        await h.finish();
        assert.doesNotMatch(h.messages.at(-1).content, /describe_screenshot|form_\d/);
    }
    assert.match(h.messages.at(-1).content, /Review gate stalled/);
});

test("optional inspection does not invalidate a fresh scripted review", async t => {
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
    const reviewEdit = { oldText: '"review": null', newText: '"review":' + JSON.stringify(h.review()) };
    const edit = edits => h.emit("tool_call", { toolName: "edit", toolCallId: "edit", input: { path: h.file, edits } });
    const downgrade = { oldText: '"priority": "must"', newText: '"priority": "should"' };
    assert.equal((await edit([reviewEdit, downgrade])).block, true);
    assert.equal(await edit([reviewEdit]), undefined);
    assert.equal(JSON.parse(readFileSync(h.file)).review, null, "The preview must never write to disk");
});

test("a normal prompt leaves the completed gate dormant until an injected revision", async t => {
    const h = await addonFixture(t);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.finish();
    await h.reload();
    await h.emit("before_agent_start", { messageType: "user", prompt: "Tell me about the portal rule" });
    assert.deepEqual(h.rules, {});
    assert.equal(await h.emit("session_before_compact", { reason: "threshold" }), undefined);
    h.task.review = null;
    h.task.requirements[0].checks.push("Check that the stored values are unchanged.");
    const entries = h.entries.length;
    assert.equal(await h.emit("tool_call", { toolName: "write", input: { path: h.file, content: JSON.stringify(h.task) } }), undefined);
    assert.equal(h.entries.length, entries);
    assert.equal(h.state().status, "complete");
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    assert.equal(h.state().status, "reopened");
    await h.implement();
    await h.read(guideline);
    const fresh = h.review();
    fresh.results.verdicts[0].evidence = "Portal write raised AccessError and stored values did not change.";
    await h.saveReview(fresh);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("an injected contract write can update the baseline before upgrade and verification", async t => {
    const h = await harness(t, { planning: true });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const updated = { ...h.task, changes: ["Installed baseline", "Verified CRM registry"] };
    assert.equal(await h.write(h.file, JSON.stringify(updated)), undefined);
    await h.finish();
    await h.write(path.join(h.repo, "__manifest__.py"), "{}");
    const calls = [];
    h.exec = (_cmd, args) => {
        calls.push(JSON.parse(args.at(-1)));
        return { code: 0, stdout: "OK" };
    };
    await assert.rejects(h.tools.odoo_module({ addons: [h.repo], action: "upgrade" }), /Implementation allows/);
    await h.reload();
    await h.tools.odoo_source({ addons: [h.repo], action: "check-diff" });
    assert.deepEqual(calls, [
        { action: "check-diff", base: h.task.base.commit },
    ]);
    assert.equal(h.messages.length, 1);
});

test("an injected edit can revise commitments once and cannot switch the target", async t => {
    const h = await harness(t, { planning: true });
    const digest = () => h.entries.at(-1).data.plan.digest;
    await h.finish();
    const before = digest();
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.match(await h.rejectDraft({ ...h.task, addons: [path.join(h.repo, "other")] }), /targets/);
    await h.write(h.file, JSON.stringify(h.task));
    assert.equal(digest(), before);
    await h.emit("message_start", { message: { role: "user", content: "Change the portal check" } });
    assert.match(await h.write(path.join(h.repo, "hooks.py"), "pass"), /Odoo planning only/);
    const revised = structuredClone(h.task);
    revised.requirements[0].description = "Show the refusal to the portal user.";
    assert.equal(await h.editPlan(h.task.requirements[0].description, revised.requirements[0].description), undefined);
    await h.finish();
    const accepted = digest();
    assert.notEqual(accepted, before);
    await h.scriptPlan(h.task);
    assert.equal(digest(), accepted);
    assert.match(await h.write(h.file, JSON.stringify(h.task)), /contract requirement 1/);
    await h.scriptPlan(revised);
    await h.finish();
    await h.scriptPlan({ ...revised, task: "Attempt during review" });
    assert.equal(digest(), accepted);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Restore the original contract/);
});

test("a stale or failed revision requires a successful contract save under the injection", async t => {
    const h = await harness(t, { planning: true });
    const revised = { ...h.task, task: "New user request" };
    await h.finish();
    const before = h.entries.at(-1).data.plan.digest;
    await h.scriptPlan(revised);
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const readOnly = { toolName: "bash", toolCallId: "status", input: { command: "git status" } };
    await h.emit("tool_call", readOnly);
    await h.emit("tool_result", { ...readOnly, isError: false });
    assert.equal(h.entries.at(-1).data.plan.digest, before);
    assert.match(await h.rejectDraft({ ...revised, addons: [path.join(h.repo, "another")] }), /targets/);
    assert.equal(h.entries.at(-1).data.plan.digest, before, "Reload must preserve the original addon after a stale save");
    await h.write(h.file, JSON.stringify(revised), true);
    await h.emit("tool_call", readOnly);
    await h.emit("tool_result", { ...readOnly, isError: false });
    assert.equal(h.entries.at(-1).data.plan.digest, before);
    assert.equal(await h.write(h.file, JSON.stringify(revised)), undefined);
    await h.finish();
    assert.notEqual(h.entries.at(-1).data.plan.digest, before);
});

test("new checks and requirements survive revision, compaction and reload and need final evidence", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
    const extra = { ...h.task.requirements[0], id: "2", description: "Batch send skips leads without a user ID." };
    h.task.requirements.push(extra);
    h.task.requirements[0].checks.push("Verify the original values are preserved.");
    h.task.requirements[0].scope[0].guidelines.push(testRule);
    h.task.requirements[0].scope = [{ ...h.task.requirements[0].scope[0], area: "addons/repo/tests/test_batch.py" }];
    h.task.changes.push("Added the missing ID scenario after inspecting the composer.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.emit("session_compact");
    assert.equal(h.messages.at(-1).customType, "task-resume");
    assert.match(h.messages.at(-1).content, /Requirement #1/);
    await h.reload();
    for (const remove of [
        plan => plan.requirements.pop(),
        plan => plan.requirements[0].checks.pop(),
    ]) {
        const changed = structuredClone(h.task);
        remove(changed);
        assert.match(await h.write(h.file, JSON.stringify(changed)), /contract/);
    }
    h.task.changes.push("Confirmed on the installed registry.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.implement();
    await h.write(path.join(h.repo, "models/loan.py"), "# Fixture\n");
    await h.read(guideline);
    const partial = h.review();
    partial.results.verdicts.pop();
    await h.saveReview(partial);
    await h.finish();
    assert.match(h.messages.at(-1).content, /missing requirement IDs: 2/);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("adaptive writes protect the contract against replacement and mixed edits", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
    for (const change of [
        plan => plan.task = "Different objective",
        plan => plan.base.branch = "other",
        plan => plan.base.commit = "abcdef0",
        plan => plan.addons = [path.join(h.repo, "other")],
        plan => plan.requirements[0].checks = ["A weaker check"],
        plan => plan.requirements[0].id = "replaced",
        plan => plan.requirements[0].description = "A portal user can write.",
        plan => plan.requirements[0].priority = "should",
        plan => plan.requirements[0].source = "Other requirement",
        plan => plan.requirements[0].scope[0].area = "addons/other/models/lead.py",
    ]) {
        const changed = structuredClone(h.task);
        changed.changes.push("New information");
        change(changed);
        assert.match(await h.write(h.file, JSON.stringify(changed)), /contract/);
    }
    assert.match(await h.editPlan("models/library_loan.py", "../other/models/loan.py"), /inside the task addon/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, review: h.review() })), /findings intact/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, requirements: [...h.task.requirements, ...h.task.requirements] })), /Duplicate requirement/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
    await h.finish();
    assert.match(await h.editPlan('"priority":"must"', '"priority":"should"'), /Keep contract requirement/);
});

test("overlapping plan edits cannot overwrite a newly accepted check", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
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
    await h.finish();
    assert.equal(await h.write(path.join(h.repo, "__manifest__.py"), "{}"), undefined);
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
    h.exec = () => ({ code: 0, stdout: "OK" });
    await h.tools.odoo_shell({ addons: [h.repo], code: "pass" });
    await h.finish();
    await h.finish();
    assert.match(h.messages.at(-1).content, /Restore the original contract/);
});

test("one failed SHOULD blocks review even if all other requirements pass", async t => {
    const h = await harness(t, { managed: true, planning: true });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    h.task.requirements[0].priority = "should";
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    for (let id = 2; id <= 10; id++) h.task.requirements.push({ ...h.task.requirements[0], id: String(id) });
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.reload();
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });

    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.implement();
    await h.read(guideline);
    const review = h.review();
    failReview(review);
    await h.saveReview(review);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Requirement #1 \(SHOULD\)/);
    assert.notEqual(h.state().status, "complete");
});

test("the contract requires a usable target list and cannot switch it on resume", async t => {
    const h = await harness(t, { planning: true });
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const alternate = path.join(path.dirname(h.file), "other_requirements.json");
    assert.match(await h.write(alternate, JSON.stringify(h.task)), /current contract/);
    for (const addons of [undefined, [], [h.repo, h.repo], [h.repo + "/../repo"], "all", "base", "addons/other", "repo,other", ["repo", "other"]]) {
        assert.match(await h.rejectDraft({ ...h.task, addons }), /addon/);
    }
    assert.match(await h.rejectDraft({ ...h.task, addons: [path.join(h.repo, "other")] }), /targets.*repo/);
    await h.write(h.file, JSON.stringify(h.task));
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
});

test("multi-addon scope stays pinned through reload and requires fresh shared evidence", async t => {
    const h = await harness(t, { planning: true, configureTask(task) {
        task.addons = ["fs_attachment", "fs_storage"].map(name => path.join(task.addons[0], name));
    } });
    await h.finish();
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
    for (const invalid of [[], ["fs_storage"], [addons[1], addons[1]], [addons[1], duplicate]]) {
        await assert.rejects(h.tools.odoo_module({ addons: invalid, action: "status" }), /addon/);
    }
    await h.implement();
    await h.read(guideline);
    const review = { ...h.review(), reviewedFiles };
    await h.saveReview(review);
    for (const partial of [[addons[1]], [...addons].reverse()]) {
        await assert.rejects(h.verify({ addons: partial }), /all contract addons/);
    }
    h.exec = (_cmd, args) => {
        if (args.at(-4) !== "odoo_verify") {
            assert.deepEqual(JSON.parse(args.at(-3)), { addons: [addons[1]], database });
            return { code: 0, stdout: "OK" };
        }
        assert.deepEqual(JSON.parse(args.at(-3)), { addons, database });
        return { code: 0, stdout: JSON.stringify({ module: "fs_attachment,fs_storage", checks: ["suite"], log: "qa", screenshots: [] }) };
    };
    await h.verify({ addons });
    await h.tools.odoo_shell({ addons: [addons[1]], code: "env.cr.commit()" });
    assert.notEqual(h.state().status, "complete");
    await h.verify({ addons });
    await h.write(path.join(addons[1], "__manifest__.py"), "{'name': 'Changed'}");
    commit();
    assert.notEqual(h.state().status, "complete");
    await h.verify({ addons });
    await h.saveReview(review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("implementation confines subprocess writes and leaves progress to the gate", async t => {
    const h = await harness(t, { managed: true, planning: true, count: 2, configureTask(task) {
        task.addons = [path.join(task.addons[0], "addons", "loans")];
        mkdirSync(task.addons[0], { recursive: true });
    } });
    await h.finish();
    const progress = path.join(h.dir, "progress.json");
    const before = readFileSync(progress, "utf8");
    const addon = h.task.addons[0];
    const file = path.join(addon, "loan.py");
    const run = async command => {
        const input = { command };
        const decision = await h.emit("tool_call", { toolName: "bash", input });
        assert.equal(decision?.block, undefined, decision?.reason);
        return spawnSync("bash", ["-c", input.command], { cwd: h.repo, encoding: "utf8", env: { ...process.env,
            GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } });
    };
    assert.match((await run(`python3 - <<'PY'\nopen('${progress}', 'w').write('[]')\nPY`)).stderr, /Permission denied/);
    assert.equal(readFileSync(progress, "utf8"), before);
    symlinkSync(progress, path.join(addon, "alias"));
    assert.match((await run(`echo bad > ${addon}/alias`)).stderr, /Permission denied/);
    assert.match(await h.write(path.join(addon, "alias"), "bad"), /Edit only/);
    assert.match((await run("touch unrelated")).stderr, /Permission denied/);
    assert.ok((await h.emit("tool_call", { toolName: "describe_screenshot", input: { path: progress } })).block);
    for (const command of ["git switch -c task-loans", `echo ok > ${file}`, `rm ${addon}/alias`,
        `cd ${addon} && git add -- loan.py && git commit -m '[FIX] loans: save loans' -m 'Keep the saved loan available.'`]) {
        const result = await run(command);
        assert.equal(result.status, 0, result.stderr);
    }
    assert.equal(execFileSync("git", ["-C", h.repo, "show", "HEAD:addons/loans/loan.py"], { encoding: "utf8" }), "ok\n");
    await h.turn("Handoff: saved loan");
    assert.equal(JSON.parse(readFileSync(progress))[0].id, "1");
    assert.match(h.messages.at(-1).content, /Requirement #2/);
});

test("managed tasks allow scratch writes and edits without opening paths outside /tmp", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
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
    assert.equal((await h.emit("tool_call", { toolName: "edit", input: { path: manifest } })).block, true);
});

test("partial reports cannot unlock tests and the final verdict drives correction", async t => {
    const h = await harness(t, { count: 2 });
    const verify = () => h.emit("tool_call", { toolName: "odoo_verify", input: {} });
    const initial = h.review();
    await h.saveReview({ results: { ...initial.results, verdicts: initial.results.verdicts.slice(0, 1) } });
    assert.equal((await verify()).block, true);
    await h.saveReview(initial);
    assert.equal(await verify(), undefined);
    failReview(initial, 1, "Portal write succeeded.");
    await h.saveReview(initial);
    const step = await h.finish();
    assert.match(step.entries[1].content, /Portal write succeeded/);
    assert.doesNotMatch(step.entries[1].content, /Guidelines read|security.md#access/);
});

test("managed verification waits for initial verdicts and accepts revised evidence", async t => {
    const h = await addonFixture(t);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const verify = () => h.emit("tool_call", { toolName: "odoo_verify", input: h.params });
    assert.equal((await verify()).block, true);
    assert.equal(await h.write(h.file, JSON.stringify({ ...h.task, review: null })), undefined);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Follow the system review instructions/);
    assert.match((await verify()).reason, /fresh review.results/);
    await h.read(guideline);
    const initial = h.review();
    failReview(initial);
    await h.saveReview(initial);
    const projected = await h.emit("context_with_system", { messages: [] });
    const reassessment = projected.messages[0].sections.odoo_assignment;
    assert.match(reassessment, /Initial review.results saved.*as needed/);
    assert.match(reassessment, /ANY failed ID.*Pi reopens/);
    assert.match(reassessment, /ALL IDs pass and no findings.*4 short lines/);
    assert.match(reassessment, /Review passed on <branch> at <commit>.*<passed>\/<total>/);
    assert.match(reassessment, /NEVER paste JSON, individual verdicts or the guideline list into chat/);
    assert.equal(await verify(), undefined);
    await h.verify(h.params);
    await h.saveReview(h.review());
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
    await h.implement();
    const requests = h.messages.length;
    await h.saveReview(h.review());
    await h.verify(h.params);
    await h.read(guideline);
    await h.verify(h.params);
    await h.saveReview({ ...h.review(), reviewedFiles: ["__manifest__.py", "models/loan.py"] });
    await h.finish();
    assert.equal(h.messages.length, requests);
    assert.equal(h.state().status, "complete");
});

test("technical plans can change across reloads while business checks stay pinned", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
    h.task.changes.push("1: Test the denied write via the ORM.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.reload();
    h.task.requirements[0].scope = [{ area: "controllers/portal.py", guidelines: [...pythonRules, controllerRule] }];
    h.task.changes.push("1: Exercise the portal route instead and verify the saved value.");
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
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
    await h.implement();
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
    h.file = path.join(h.root, "tasks", h.entries.at(-1).data.id, "requirements.json");
    assert.match(await h.rejectDraft({ ...h.task, requirements: [] }), /requirements.*at least/);
    await h.write(h.file, content, true);
    assert.equal(h.entries.at(-1)?.data?.plan, undefined);
    assert.equal(await h.write(h.file, content), undefined);
    await h.finish();
    assert.equal(h.entries.at(-1).data.plan.file, h.file);
    assert.match(h.messages.at(-1).content, /Requirement #1/);
});

test("injected steering revises an open plan and starts a new review without a manual skill read", async t => {
    const h = await addonFixture(t);
    await h.read(guideline);
    await h.saveReview(h.review());
    await h.emit("message_start", { message: { role: "user", content: [{ type: "text", text: injection }] } });
    h.task.changes.push("Clarify the state to check after the denied write.");
    h.task.requirements[0].checks.push("Check the confirmed loan is unchanged.");
    assert.match(await h.rejectDraft(h.task), /review.*null/);
    h.task.review = null;
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    await h.implement();
    assert.match(h.messages.at(-1).content, /Follow the system review instructions/);
    await h.finish();
    assert.match(h.messages.at(-1).content, /Save fresh review.results/);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

for (const origin of ["review finding", "verification failure"]) {
    test(`${origin} updates the contract, commits normally and requires a fresh review`, async t => {
        const h = await addonFixture(t);
        const run = h.exec;
        if (origin === "verification failure") {
            h.exec = () => ({ code: 1, stderr: "test_portal_write_denied: AccessError not raised" });
            for (let attempt = 0; attempt < 3; attempt++) {
                await assert.rejects(h.verify(h.params), /AccessError not raised/);
            }
            await assert.rejects(h.verify(h.params), /limit of 3/);
        }

        const failed = h.review();
        failReview(failed, 0, origin + " denied write missing");
        await h.saveReview(failed);
        await h.finish();
        assert.ok(h.messages.at(-1).content.includes(origin));
        assert.equal((await h.emit("tool_call", { toolName: "odoo_verify", input: h.params })).block, true);
        await h.write(path.join(h.repo, "models/loan.py"), "# Deny portal changes to confirmed loans\n");
        await h.emit("tool_call", { toolName: "bash", toolCallId: "fix", input: { command: "git commit" } });
        h.commit();
        const fresh = await h.turn("Handoff: denied portal writes, regression passed", [{}]);
        const saved = JSON.parse(readFileSync(h.file));
        assert.deepEqual(saved.review, failed);
        h.task.changes = saved.changes;
        assert.equal(fresh.entries[0].firstKeptEntryId, null);
        assert.equal(fresh.entries[1].customType, "review-gate");
        await h.finish();
        assert.match(h.messages.at(-1).content, /Save fresh review.results/, "The earlier verdict must expire");
        h.exec = run;
        await h.saveReview(h.review());
        await h.verify(h.params);
        await h.saveReview(h.review());
        await h.finish();
        assert.equal(h.state().status, "complete");
        assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
    });
}

test("plain follow-ups resume a blocked assignment across reload without redispatch or revision rights", async t => {
    const h = await harness(t, { planning: true, count: 2 });
    await h.finish();
    await h.turn("Blocked: stale finding");
    await h.finish();
    await h.reload(false);
    for (const prompt of ["Reject the stale finding", "Keep the customer deployment"]) {
        h.entries.push({ type: "message", message: { role: "user", content: prompt } });
        await h.emit("before_agent_start", { messageType: "user", prompt });
        await h.emit("message_start", { message: { role: "user", content: prompt } });
        assert.match(h.rules.odoo_workflow, /absolute addon directories/);
        assert.equal((await h.emit("tool_call", { toolName: "odoo_verify", input: {} })).block, true);
        assert.match(await h.write(h.file, JSON.stringify({ ...h.task, task: "Different task" })), /Keep contract field task/);
        assert.equal(await h.turn("", [{}]), undefined);
        assert.equal(await h.finish(), undefined);
    }
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "custom", message: { customType: "auto-recover" } });
    assert.match(h.rules.odoo_workflow, /absolute addon directories/);
    assert.match((await h.turn("Handoff: existing behavior confirmed")).entries[1].content, /Requirement #2/);
});

test("reinjection alone does not compact a pending assignment", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.equal(await h.turn("", [{}]), undefined);
    assert.equal(await h.finish("completed", "Clarify?"), undefined);
});

test("idle compaction never queues a task reminder for the next user prompt", async t => {
    const h = await harness(t);
    const messages = h.messages.length;
    h.ctx.isIdle = () => true;
    await h.emit("session_compact");
    assert.equal(h.messages.length, messages);
});

test("plain steering preserves the active review and its verification access", async t => {
    const h = await harness(t);
    await h.saveReview(h.review());
    await h.emit("message_start", { message: { role: "user", content: "Check the portal denial too" } });
    assert.equal(await h.emit("tool_call", { toolName: "odoo_verify", input: {} }), undefined);
    await h.saveReview(h.review());
    assert.equal(await h.finish(), undefined);
    assert.equal(h.state().status, "complete");
});

test("verification closes after review and stays unavailable outside managed tasks", async t => {
    const h = await addonFixture(t);
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
    const blocked = async () => {
        assert.equal((await h.emit("tool_call", { toolName: "odoo_verify", input: h.params })).block, true);
        await assert.rejects(h.verify(h.params), /only during managed review/);
        const messages = [{ role: "system", toolsAdded: [{ name: "odoo_verify" }] }];
        assert.deepEqual((await h.emit("context_with_system", { messages })).messages[0].toolsAdded, []);
    };
    await blocked();
    await h.emit("before_agent_start", { messageType: "user", prompt: "Check the working tree" });
    await blocked();
    const sections = { preamble: "Pi", docs: "Pi documentation", skills: "catalog", rules: "general rules" };
    const ordinary = await h.emit("context_with_system", { messages: [{ role: "system", content: "", sections }] });
    assert.deepEqual(ordinary.messages[0].sections, sections);
    await h.write(path.join(h.repo, "models/loan.py"), "# Local edit\n");
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    assert.equal(await h.write(h.file, JSON.stringify({ ...h.task, review: null })), undefined);
    await h.finish();
    await h.read(guideline);
    const fresh = h.review();
    fresh.results.verdicts[0].evidence = "Rechecked portal denial with the local edit.";
    await h.saveReview(fresh);
    await h.finish();
    assert.equal(h.state().status, "complete", "Review does not require a clean working tree");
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

test("logs and artifacts share one directory per Pi session", async t => {
    const h = await addonFixture(t);
    const paths = [];
    h.exec = (_command, args) => {
        paths.push(args.at(-2));
        return { code: 0, stdout: "OK" };
    };
    const status = () => h.tools.odoo_module({ addons: [h.repo], action: "status" });
    await status();
    h.ctx.sessionManager.getSessionId = () => "next-session";
    await status();
    assert.deepEqual(paths, ["/tmp/pi-odoo-test-session", "/tmp/pi-odoo-next-session"]);
    h.ctx.sessionManager.getSessionId = () => "../outside";
    await assert.rejects(status(), /Invalid Pi session ID/);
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
    const run = (tool, input, expected = input) => {
        h.exec = (command, args) => {
            assert.equal(command, "env");
            assert.ok(args.some(arg => arg.endsWith("/odoo_tools/operations.py")));
            assert.equal(args.at(-4), tool);
            assert.deepEqual(JSON.parse(args.at(-3)), { addons: [addon], database: "test_repo" });
            assert.deepEqual(JSON.parse(args.at(-1)), expected);
            return { code: 0, stdout: "OK" };
        };
        return h.tools[tool]({ addons: [addon], ...input });
    };
    h.exec = verify;
    const result = await h.verify(h.params);
    assert.doesNotMatch(JSON.stringify(result), /odoo-bin/);
    await run("odoo_shell", { code: "env['res.partner'].create({'name': 'Fixture'})\nenv.cr.commit()" });
    h.exec = verify;
    await h.verify(h.params);
    h.task.review.results.verdicts[0].evidence = "TestLoan.test_read verified the partner name after upgrade.";
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("server discovers the bound port from its log and checks health before returning", async t => {
    const h = await addonFixture(t);
    const start = { addons: [h.repo], action: "start" };
    await assert.rejects(h.tools.odoo_server({ ...start, args: ["--http-port=8069"] }), /Unknown option/);
    const bin = path.join(h.root, ".venv/bin");
    mkdirSync(bin, { recursive: true });
    const log = path.join(h.root, "server.log");
    writeFileSync(path.join(bin, "python"), `#!/usr/bin/env node
const fs = require("node:fs");
const log = ${JSON.stringify(log)};
console.log(JSON.stringify({log}));
const server = require("node:http").createServer((req, res) => {
    res.end(JSON.stringify({status: req.url === "/web/health" ? "pass" : "fail"}));
});
server.listen(0, "127.0.0.1", () => {
    const url = "127.0.0.1:" + server.address().port;
    fs.writeFileSync(log, "INFO ? odoo.service.server: HTTP service running on " + url + "\\n");
});
`, { mode: 0o755 });
    const result = await h.tools.odoo_server(start);
    try {
        const address = readFileSync(log, "utf8").trim().split(" ").at(-1);
        assert.ok(result.content[0].text.includes("http://" + address + " PID "));
    } finally {
        await h.tools.odoo_server({ ...start, action: "stop" });
    }
});

test("verification is bound to the addon database and active contract", async t => {
    const h = await addonFixture(t);
    h.exec = () => assert.fail("invalid scope must never start a process");
    await assert.rejects(h.tools.odoo_server({ addons: [h.repo], action: "stop" }), /No server owned/);
    await assert.rejects(h.verify({ ...h.params, database: "test_other" }), /database/);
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
    for (const action of ["python-lint-diff", "python-lint-all", "python-format-diff", "python-format-all"]) {
        await h.tools.odoo_source({ addons: [h.repo], action });
    }
    assert.deepEqual(calls, [
        { action: "python-lint-diff", base: h.task.base.commit },
        { action: "python-lint-all" },
        { action: "python-format-diff", base: h.task.base.commit },
        { action: "python-format-all" },
    ]);
    await h.saveReview(h.task.review);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("JavaScript previews use the pinned base and shell calls leave verdicts to the reviewer", async t => {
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
    await h.tools.odoo_source({ addons: [addon], action: "js-lint-diff" });
    await h.tools.odoo_source({ addons: [addon], action: "js-format-all" });
    await h.tools.odoo_shell({ addons: [addon], code, user: "base.user_demo" });
    assert.deepEqual(calls, [
        ["odoo_source", { action: "js-lint-diff", base: h.task.base.commit }],
        ["odoo_source", { action: "js-format-all" }],
        ["odoo_shell", { code, user: "base.user_demo" }],
    ]);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("final verification preserves every extracted failure", async t => {
    const h = await addonFixture(t);
    const message = [
        "suite failed (/logs/qa.log)",
        "FAIL: TestDelivery.test_timeout",
        "AssertionError: expected unknown, got rejected",
        "x".repeat(1500),
        "ERROR: TestDelivery.test_portal",
        "AccessError: write denied",
    ].join("\n");
    h.exec = () => ({ code: 1, stderr: message });
    await assert.rejects(h.verify(h.params), error => error.message.endsWith(message));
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
                scope: [{ area: "tests/test_upgrade.py", guidelines: [...pythonRules, testRule] }],
                checks: ["TestUpgrade.test_partner_survives finds the committed QA partner."],
            };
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
    assert.equal((await h.finish()).entries[1].customType, "task-resume");
    for (const [file, content] of Object.entries(files)) {
        assert.equal(await h.write(path.join(h.repo, file), content), undefined);
    }
    await h.emit("tool_call", { toolName: "bash", input: { command: "git commit" } });
    execFileSync("git", ["-C", h.repo, "add", "."]);
    execFileSync("git", ["-C", h.repo, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "QA fixture"]);
    await h.turn("", [{}]);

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
    const params = target;
    await h.turn("Handoff: code ready");
    h.task.changes = JSON.parse(readFileSync(h.file)).changes;
    await h.emit("before_agent_start", { messageType: "custom", message: { customType: "review-gate" } });
    await h.read(guideline);
    await h.saveReview(h.review());
    const status = await h.tools.odoo_module({ ...target, action: "status" });
    assert.match(status.content[0].text, /test_repo absent/);
    await h.tools.odoo_module({ ...target, action: "install" });
    if (multi) {
        await h.tools.odoo_module({ ...target, action: "upgrade" });
    }
    // A stale rc file must not change the connection or paths after install.
    env.ODOO_ADDONS_PATH = checkout;
    env.ODOO_RC = path.join(h.root, ".odoorc");
    writeFileSync(env.ODOO_RC, "[options]\ndb_host = /nonexistent\nhttp_port = invalid\n");
    const list = await h.tools.odoo_module({ ...target, action: "list" });
    assert.match(list.content[0].text, /qa_dependency/);
    await assert.rejects(h.verify(params), /TestUpgrade.test_partner_survives|suite failed/);
    const review = { ...h.review(), reviewedFiles: Object.keys(files) };
    let stopped = false;
    for (let attempt = 0; attempt < 5; attempt++) {
        review.results.findings = [];
        failReview(review, 0, `QA partner absent, attempt ${attempt}`);
        await h.saveReview(review);
        await h.finish();
        if (h.messages.at(-1).content.includes("Review gate stalled")) {
            stopped = true;
            break;
        }
        assert.equal(h.messages.at(-1).customType, "task-resume");
        await h.turn("Handoff: fixture installed");
        h.task.changes = JSON.parse(readFileSync(h.file)).changes;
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
    await h.read(guideline);
    await h.saveReview(h.review());
    const result = await h.verify({ ...params, limit_time_real: 180, screenshots: "qa shots" });
    assert.match(result.content[0].text, multi ? /suite 2, repo: 1 executed, storage: 1 executed/ : /suite 1/);
    const verifyCall = JSON.parse(nativeCalls.at(-1).at(-1));
    assert.equal(verifyCall.limit_time_real, 180);
    assert.equal(verifyCall.screenshots, path.join(h.repo, "qa shots"));
    const reportPath = result.content[0].text.split("\n")[1];
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const testCommands = report.commands.filter(command => command.includes("--test-tags"));
    assert.ok(testCommands.length >= 2);
    assert.ok(testCommands.every(command => command.includes("--limit-time-real=180") && command.includes("--screenshots=")));
    review.results.findings = [];
    review.results.verdicts[0] = { id: "1", passes: true, evidence: "TestUpgrade.test_partner_survives passed after the populated upgrade." };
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

test("fresh review drops implementation history once and keeps follow-up context", async t => {
    const h = await harness(t, { planning: true });
    const { SessionManager } = await import(agent);
    const session = SessionManager.inMemory();
    for (const entry of toolBoundary(h).context.contextEntries) session.appendMessage(entry.messages[0]);
    const step = await h.implement();
    assert.equal(step.continue, true);
    const [reset, request] = step.entries;
    assert.equal(reset.type, "compaction");
    assert.equal(reset.firstKeptEntryId, null);
    session.appendCompaction(reset.summary, reset.firstKeptEntryId, 100);
    session.appendCustomMessageEntry(request.customType, request.content, request.display);
    const active = session.buildSessionProjection().entries.map(e => e.sourceEntry);
    assert.deepEqual(active.map(e => e.type), ["compaction", "custom_message"]);
    assert.doesNotMatch(JSON.stringify(active), /old instructions|a{500}/);
    assert.ok(request.content.includes(h.file));
    assert.doesNotMatch(request.content, /set review to null|beyond the listed requirements/i);
    const retry = await h.finish();
    assert.deepEqual(retry.entries.map(e => e.type), ["custom_message"]);
});

test("a full context without a commit never triggers a managed checkpoint", async t => {
    const h = await harness(t, { planning: true, contextTokens: 524_288, contextWindow: 524_288 });
    await h.finish();
    h.messages.length = 0;
    const turn = toolBoundary(h);
    await h.emit("tool_call", { toolName: "bash", toolCallId: "status", input: { command: "git status" } });
    assert.equal(await h.emit("turn_end", turn), undefined);
    assert.equal(h.summaryPrompt, undefined);
    assert.equal(h.compactions, 0);
    assert.equal(h.messages.length, 0);
});

test("compaction reminds without blocking edits or weakening review protections", async t => {
    const h = await harness(t);
    writeFileSync(path.join(h.repo, "AGENTS.md"), "Workspace rules");
    await h.emit("session_compact");
    assert.equal(h.messages.at(-1).customType, "review-gate");
    assert.match(h.messages.at(-1).content, /AGENTS.md.*migration_requirements.json/);
    const edit = target => h.emit("tool_call", { toolName: "edit", input: { path: target } });
    assert.equal(await edit(path.join(h.repo, "model.py")), undefined);
    assert.match((await edit("/virtual/unrelated.py")).reason, /Edit only/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, task: "Changed" })), /Keep contract field/);
    assert.equal(await h.write(h.file, JSON.stringify({ ...h.task, review: h.review() })), undefined);
});

test("managed tasks allow native threshold, manual and overflow compaction", async t => {
    const h = await harness(t, { planning: true });
    const compact = reason => h.emit("session_before_compact", { reason });
    assert.equal(await compact("threshold"), undefined);
    assert.equal(await compact("manual"), undefined);
    assert.equal(await compact("overflow"), undefined);
    await h.emit("message_start", { message: { role: "user", content: "Ordinary prompt" } });
    assert.equal(await compact("threshold"), undefined);
});

test("reloading a compacted task does not block contract writes", async t => {
    const h = await harness(t, { managed: true, planning: true });
    h.entries.push({ type: "compaction", summary: "Earlier checkpoints" });
    await h.reload();
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
});

test("assignment formats business fields and omits unrelated or empty sections", async t => {
    const h = await harness(t, { planning: true, count: 2, configureTask(task) {
        task.requirements[1].source = "Original planning context.";
        task.requirements[1].checks = ["Verify the confirmed loan form is read-only for portal users."];
        task.requirements[1].scope = [{ area: "views/form.xml", guidelines: [architecture, pythonRules[0], viewRule] }];
    } });
    const first = (await h.finish()).entries[1].content;
    assert.equal(first.split("\n")[0], `Read AGENTS.md, the full contract at ${h.file} and required skills. Check Git, source and logs.`);
    assert.doesNotMatch(first, /Replace obsolete code|Run focused tests/);
    assert.ok(first.includes("Requirement #1 (MUST): " + h.task.requirements[0].description));
    assert.ok(first.includes("Addons: " + h.repo));
    assert.ok(first.includes("Acceptance checks:\n" + h.task.requirements[0].checks.map((check, i) => (i + 1) + ". " + check).join("\n")));
    assert.match(first, /Area: models\/library_loan.py/);
    assert.doesNotMatch(first, /Leave test execution|Review owns test execution/);
    assert.doesNotMatch(first, /guideline/i);
    assert.doesNotMatch(first, /Community:|xml.md/);
    assert.doesNotMatch(first, /form.xml/);
    assert.doesNotMatch(first, /## |Source: |Previous handoff|Observed failure|Original planning context|review-gate|odoo_verify/);
    assert.ok(!first.includes(h.task.task));
    const second = (await h.turn("Handoff: draft remained editable")).entries[1].content;
    assert.doesNotMatch(second, /Source: |Original planning context|library_loan|orm.md|Community:/);
    assert.ok(second.includes("Area: views/form.xml"));
    assert.doesNotMatch(second, /guideline/i);
    assert.equal(JSON.parse(readFileSync(h.file)).requirements[1].source, "Original planning context.");
    assert.match(second, /Previous handoff: draft remained editable/);
});

test("planning, commits and corrections isolate each outcome and keep only the latest handoff", async t => {
    const h = await harness(t, { planning: true, count: 4, configureTask(task) {
        for (const row of task.requirements) row.description = "Outcome " + row.id;
    } });
    const check = (step, id) => {
        const [reset, message] = step.entries;
        assert.equal(reset.firstKeptEntryId, null);
        assert.equal(message.customType, "task-resume");
        assert.match(message.content, /AGENTS.md/);
        assert.deepEqual(message.content.match(/Outcome \d/g), ["Outcome " + id]);
        assert.ok(message.content.includes(h.file));
        assert.doesNotMatch(message.content, /review-gate|odoo-review|odoo_verify/);
        return message.content;
    };
    check(await h.finish(), 1);
    assert.equal(await h.turn("Blocked: missing registry"), undefined);
    assert.equal(await h.finish(), undefined);
    assert.match((await h.turn("Handoff: ")).entries[0].content, /Handoff:/);
    const git = (...args) => execFileSync("git", ["-C", h.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
    const shell = () => h.emit("tool_call", { toolName: "bash", toolCallId: "shell", input: { command: "script" } });
    await shell();
    git("checkout", "-qb", "feature");
    assert.equal(await h.turn("", [{}]), undefined);
    await h.write(path.join(h.repo, "model.py"), "test");
    assert.match((await h.turn("Handoff: looks good")).entries[0].content, /Uncommitted/);
    await shell();
    git("add", ".");
    git("commit", "-qm", "First increment");
    assert.match(check(await h.turn("Handoff: Blocked unauthorized writes, denial tested", [{}]), 2), /denial tested/);
    await h.reload();
    const third = check(await h.turn("Handoff: second passed"), 3);
    assert.doesNotMatch(third, /denial tested/);
    assert.match(third, /second passed/);
    check(await h.turn("Handoff: third passed"), 4);
    assert.equal((await h.turn("Handoff: fourth passed")).entries[1].customType, "review-gate");
    h.task.changes = JSON.parse(readFileSync(h.file)).changes;
    assert.deepEqual(h.task.changes.map(c => c.id), ["1","2","3","4"]);
    const failed = h.review();
    for (const i of [1,3]) failReview(failed, i, "Defect " + i);
    failed.results.verdicts.reverse();
    await h.saveReview(failed);
    const fix = check(await h.finish(), 2);
    assert.match(fix, /Defect 1/);
    assert.match(await h.write(h.file, JSON.stringify({ ...h.task, review: null })), /findings intact/);
    assert.doesNotMatch(fix, /Defect 3/);
    await h.reload();
    assert.match(check(await h.turn("Handoff: second fixed"), 4), /Defect 3/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)).review, failed);
    assert.equal((await h.turn("Handoff: fourth fixed")).entries[1].customType, "review-gate");
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("one plain handoff advances verified work without a commit", async t => {
    const h = await harness(t, { planning: true, count: 2 });
    const prompt = (await h.finish()).entries[1].content;
    assert.match(prompt, /Handoff:/);
    assert.match(prompt, /Blocked:/);
    assert.doesNotMatch(prompt, /Verified:|JSON/);
    assert.equal(await h.turn("Investigating", [{}]), undefined);
    assert.match((await h.turn("Tests passed")).entries[0].content, /Handoff:/);
    assert.match((await h.turn("Verified: tests passed")).entries[0].content, /Handoff:/);
    assert.equal(await h.turn("Blocked: missing database"), undefined);
    assert.equal(await h.finish(), undefined);
    assert.deepEqual(JSON.parse(readFileSync(h.file)).changes, []);
    const evidence = "Requirement #8 verified against the existing dedup implementation. " +
        "Focused checks pass: TestLeoCsati 37/37 and TestCsatiInstallation 4/4. No code changes were needed.";
    const next = await h.turn("Handoff: " + evidence);
    assert.match(next.entries[1].content, /Requirement #2/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)).changes, [{ id: "1", handoff: "No commit: " + evidence }]);
});

test("long multiline handoffs advance without truncation or a commit", async t => {
    const h = await harness(t, { planning: true, count: 2 });
    await h.finish();
    const evidence = "First line\n" + "x".repeat(2000) + "\nPending browser checks";
    const next = await h.turn("Handoff: " + evidence);
    assert.match(next.entries[1].content, /Requirement #2/);
    assert.match(next.entries[1].content, /Pending browser checks/);
    assert.equal(JSON.parse(readFileSync(h.file)).changes[0].handoff, "No commit: " + evidence);
});

test("a bare commit waits for evidence across reload and technical revisions keep the cursor", async t => {
    const h = await harness(t, { planning: true, count: 2 });
    await h.finish();
    await h.write(path.join(h.repo, "loan.py"), "pass");
    await h.emit("tool_call", { toolName: "bash", input: { command: "git commit" } });
    execFileSync("git", ["-C", h.repo, "add", "."]);
    execFileSync("git", ["-C", h.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fix"]);
    const reminder = await h.turn("", [{}]);
    assert.match(reminder.entries[0].content, /Handoff:/);
    const retry = await h.turn("Handoff:   \n");
    assert.equal(retry?.continue, true);
    assert.match(retry.entries[0].content, /Handoff:/);
    assert.equal(await h.turn("Blocked: missing registry"), undefined);
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Resume with the existing commit" });
    const evidence = "portal access denied in regression test".padEnd(2000, "x");
    const next = await h.turn("Handoff: " + evidence);
    assert.match(next.entries[1].content, /Requirement #2 \(MUST\)/);
    const current = JSON.parse(readFileSync(h.file));
    assert.deepEqual(current.changes.at(-1), { id: "1", handoff: "Committed: " + evidence });
    current.requirements[1].scope[0].guidelines.push(testRule);
    assert.equal(await h.write(h.file, JSON.stringify(current)), undefined);
    await h.emit("session_compact");
    assert.match(h.messages.at(-1).content, /Requirement #2 \(MUST\)/);
    assert.doesNotMatch(h.messages.at(-1).content, /guideline/i);
    const projected = await h.emit("context_with_system", { messages: [{ role: "system", content: "" }] });
    assert.ok(projected.messages[0].sections.odoo_assignment.includes(testRule));
    assert.equal((await h.turn("Handoff: draft editable")).entries[1].customType, "review-gate");
});

test("each requirement needs scoped guidelines and rejects obsolete Community references", async t => {
    const h = await harness(t, { managed: true, planning: true });
    const row = h.task.requirements[0];
    const area = row.scope[0];
    for (const scope of [[], [{ ...area, guidelines: [] }], [{ ...area, community: ["community/odoo/orm/models.py"] }]]) {
        const task = { ...h.task, requirements: [{ ...row, scope }] };
        assert.match(await h.rejectDraft(task), /requirements.*scope/);
    }
});

test("the gate rejects superseded fields and does not require a commit plan", async t => {
    const h = await harness(t, { managed: true, planning: true });
    for (const key of ["schemaVersion", "acceptance", "planningReads", "assumptions", "commitPlan"]) {
        assert.match(await h.rejectDraft({ ...h.task, [key]: [] }), /unknown field/);
    }
    const oldScope = [{ ...h.task.requirements[0].scope[0], examples: [] }];
    assert.match(await h.rejectDraft({ ...h.task, scope: oldScope }), /unknown field/);
    const row = { ...h.task.requirements[0], feature: "Extra grouping" };
    assert.match(await h.rejectDraft({ ...h.task, requirements: [row] }), /unknown field/);
});

test("script corrections to progress cannot strand the gate on an earlier feature", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
    h.task.changes = ["Verified, pending hash"];
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    const digest = h.entries.at(-1).data.plan.digest;
    const updated = { ...h.task, changes: ["Verified, hash 32bb48a"] };
    await h.scriptPlan(updated);
    await h.scriptPlan({ ...updated, review: h.review() });
    await h.reload();
    assert.equal(h.entries.at(-1).data.plan.digest, digest);
    await h.implement();
    assert.match(h.messages.at(-1).content, /Follow the system review instructions/);
    await h.read(guideline);
    await h.scriptPlan({ ...updated, review: h.review() });
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("migration calls share one isolated database and discard historical code even on failure", async t => {
    const h = await harness(t, { planning: true, configureTask(task) {
        const [root] = task.addons;
        task.addons = ["loan", "storage"].map(name => path.join(root, name));
        for (const dir of task.addons) {
            mkdirSync(dir);
            writeFileSync(path.join(dir, "__manifest__.py"), "old");
        }
        execFileSync("git", ["-C", root, "add", "."]);
        execFileSync("git", ["-C", root, "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", "commit", "-qm", "Old"]);
        task.base.commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    } });
    const addons = [h.task.addons[1]];
    const manifest = path.join(addons[0], "__manifest__.py");
    writeFileSync(manifest, "edited");
    const trees = [];
    const calls = [];
    h.exec = (_cmd, args) => {
        const scope = JSON.parse(args.at(-3));
        const input = JSON.parse(args.at(-1));
        assert.equal(args.at(-4), "odoo_migration");
        assert.equal(scope.database, "test_loan-upgrade");
        calls.push(scope);
        if (input.action === "prepare") {
            trees.push(scope.tree);
            assert.deepEqual(scope.addons, [path.join(scope.tree, "storage")]);
            for (const name of ["storage", "loan"]) {
                assert.equal(readFileSync(path.join(scope.tree, name, "__manifest__.py"), "utf8"), "old");
            }
            assert.equal(readFileSync(manifest, "utf8"), "edited");
            if (input.code === "raise ValueError()") return { code: 1, stderr: "Fixture failed" };
        } else {
            assert.deepEqual(scope.addons, addons);
            assert.equal(scope.tree, undefined);
        }
        return { code: 0, stdout: "OK" };
    };
    await h.finish();
    h.commit();
    await h.turn("Handoff: committed migration fixture");
    const migrate = h.tools.odoo_migration;
    await assert.rejects(migrate({ addons, action: "prepare", code: "raise ValueError()" }), /Fixture failed/);
    await migrate({ addons, action: "prepare", code: "pass" });
    assert.equal(trees.length, 2);
    assert.ok(trees.every(tree => !existsSync(tree)));
    assert.equal(execFileSync("git", ["-C", h.repo, "worktree", "list"], { encoding: "utf8" }).trim().split("\n").length, 1);
    await migrate({ addons, action: "upgrade" });
    await migrate({ addons, action: "check", code: "assert env.company" });
    assert.equal(calls[2].revision, calls[3].revision);
    writeFileSync(manifest, "changed again");
    await migrate({ addons, action: "upgrade" });
    assert.notEqual(calls[2].revision, calls[4].revision);
    assert.equal(new Set(calls.map(call => call.snapshot)).size, 1);
    await assert.rejects(h.tools.odoo_module({ addons, action: "install", migration: true }), /migration/);
});

test("migration requires a contract and separates long addon names", async t => {
    const unmanaged = await harness(t, { beforeContract: true });
    writeFileSync(path.join(unmanaged.repo, "__manifest__.py"), "{}");
    await assert.rejects(unmanaged.tools.odoo_migration({ addons: [unmanaged.repo], action: "upgrade" }), /pinned task base/);
    const names = [];
    for (const suffix of ["a", "b"]) {
        const h = await harness(t, { planning: true, configureTask(task) {
            const dir = path.join(task.addons[0], "x".repeat(57) + suffix);
            mkdirSync(dir);
            writeFileSync(path.join(dir, "__manifest__.py"), "{}");
            task.addons = [dir];
        } });
        h.exec = (_cmd, args) => {
            names.push(JSON.parse(args.at(-3)).database);
            return { code: 0, stdout: "OK" };
        };
        await h.finish();
        h.commit();
        await h.turn("Handoff: committed migration fixture");
        await h.tools.odoo_migration({ addons: h.task.addons, action: "upgrade" });
    }
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
    assert.ok(names.every(name => name.length === 63 && name.endsWith("-upgrade")));
});

test("managed prompts replace Pi defaults and project the phase tools across reload and correction", async t => {
    const h = await harness(t, { managed: true, planning: true });
    const { buildSystemPromptSections } = await import(new URL("./core/system-prompt.js", agent));
    const { getCurrentSystemPrompt, getCurrentTools } = await import(new URL("./utils/transcript.js", ai));
    const names = ["read", "bash", "edit", "write", "describe_screenshot", ...Object.keys(h.definitions)];
    const system = {
        role: "system", content: "", timestamp: 1,
        toolsAdded: names.map(name => ({ name, parameters: h.definitions[name]?.parameters })),
        sections: buildSystemPromptSections({
            cwd: h.repo, selectedTools: names,
            toolSnippets: { bash: "Execute bash commands (ls, grep, find, etc.)" },
            toolGuidelines: { bash: ["Inspect PI_* variables"] },
            skills: [{ name: "odoo-review", description: "review", filePath: path.join(h.skills, reviewSkill) }],
            contextFiles: [{ path: "AGENTS.md", content: readFileSync(path.join(project, "AGENTS.md"), "utf8") }],
        }),
    };
    assert.match(system.sections.skills, /odoo-review/);
    const messages = [system, { role: "system", content: "", timestamp: 2,
        sections: { rules: system.sections.rules, model: "You are powered by a model", docs: system.sections.docs },
        toolsRemoved: [{ name: "odoo_test" }] }];
    const projectPhase = async () => {
        const result = (await h.emit("context_with_system", { messages })).messages;
        const prompt = getCurrentSystemPrompt(result);
        assert.doesNotMatch(prompt, /coding assistant running inside pi|Pi documentation|PI_\*|ls, grep, find|ls, rg, find|powered by a model|available_skills/);
        assert.match(prompt, /Third identical failure.*STOP retries/);
        assert.match(prompt, /odoo-git/);
        assert.match(prompt, /Search absolute paths with fd and rg/);
        assert.equal(result[0].sections.project_context, system.sections.project_context);
        return { prompt, tools: getCurrentTools(result), sections: result[0].sections };
    };
    const planning = await projectPhase();
    assert.match(planning.prompt, /^Odoo planning/);
    assert.match(planning.prompt, /Keep planning read-only/);
    assert.doesNotMatch(planning.prompt, /odoo_verify/);
    await h.finish();
    const impl = await projectPhase();
    assert.match(impl.prompt, /^Odoo implementation/);
    assert.ok(!impl.tools.some(tool => tool.name === "describe_screenshot"));
    assert.doesNotMatch(impl.prompt, /odoo_module|odoo_verify|review[- ]gate|review\.results/);
    assert.deepEqual(impl.tools.filter(t => t.name.startsWith("odoo_")).map(t => t.name).sort(), ["odoo_shell", "odoo_source"]);
    const source = impl.tools.find(t => t.name === "odoo_source").parameters;
    assert.ok(source.properties.action.enum.includes("check-diff"));
    assert.doesNotMatch(JSON.stringify(source), /upgrade_code|scaffold|cloc/);
    assert.equal(source.properties.args, undefined);
    await h.reload();
    assert.equal((await projectPhase()).prompt, impl.prompt);
    const read = () => h.emit("tool_call", { toolName: "read", input: { path: path.join(h.skills, reviewSkill) } });
    assert.equal(await read(), undefined);
    await h.turn("Handoff: portal edit denied");
    const review = await projectPhase();
    for (const { prompt, sections } of [planning, impl, review]) {
        assert.match(sections.project_context, /Keep only what the contract/);
        assert.doesNotMatch(sections.odoo_assignment, /Keep only what the contract/);
        assert.equal(prompt.match(/Keep only what the contract/g)?.length, 1);
        assert.match(prompt, /Judge tests by distinct acceptance behaviors, never line or branch coverage/);
        assert.doesNotMatch(prompt, /Preserve unrelated behavior/i);
    }
    assert.ok(review.prompt.includes(reviewText));
    assert.match(review.prompt, /odoo_verify .*After saving initial verdicts/);
    assert.match(review.prompt, /odoo_module .*QA installation/);
    assert.match(review.sections.odoo_assignment, /Check ALL affected outcomes for regressions/);
    assert.ok(review.tools.find(t => t.name === "odoo_source").parameters.properties.action.enum.includes("upgrade_code"));
    assert.match(system.sections.preamble, /coding assistant/);
    assert.equal(await read(), undefined);
    const failed = h.review();
    failReview(failed, 0, "odoo_verify failed: Portal edit succeeded. Run odoo_verify. Trigger review-gate. Update review.results.");
    await h.saveReview(failed);
    const step = await h.finish();
    assert.match(step.entries[1].content, /Portal edit succeeded/);
    assert.doesNotMatch(step.entries[1].content, /odoo_verify|review[- ]gate|review\.results/);
    assert.doesNotMatch(JSON.stringify(await h.emit("context_with_system", { messages })), /odoo_module|odoo_verify|review[- ]gate|review\.results/);
});

test("scripts cannot prefill results during implementation, even on failure", async t => {
    const h = await harness(t, { planning: true });
    await h.finish();
    for (const failed of [false, true]) {
        const next = { ...h.task, changes: ["Saved progress"], review: h.review() };
        await h.scriptPlan(next, failed);
        assert.deepEqual(JSON.parse(readFileSync(h.file)), { ...next, review: null });
    }
});

test("a correction commit survives shell verdict edits and proceeds to a fresh review", async t => {
    const h = await addonFixture(t);
    const failed = h.review();
    failReview(failed, 0, "Portal edit succeeded");
    await h.saveReview(failed);
    await h.finish();
    await h.write(path.join(h.repo, "models/loan.py"), "# Deny portal edit");
    await h.emit("tool_call", { toolName: "bash", toolCallId: "commit", input: { command: "git commit" } });
    h.commit();
    await h.turn("", [{}]);
    const original = JSON.parse(readFileSync(h.file));
    const edited = { ...original, changes: [...original.changes, "Checked denial"], review: h.review() };
    await h.scriptPlan(edited);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), { ...edited, review: failed });
    await h.scriptPlan({ ...edited, review: null }, true);
    assert.deepEqual(JSON.parse(readFileSync(h.file)).review, failed);
    // An interrupted tool can leave a changed file without a tool_result.
    writeFileSync(h.file, JSON.stringify(edited));
    await h.reload(false);
    await h.emit("before_agent_start", { messageType: "user", prompt: "Continue" });
    const step = await h.turn("Handoff: portal edit denied");
    assert.equal(step.entries[1].customType, "review-gate");
    const saved = JSON.parse(readFileSync(h.file));
    assert.deepEqual(saved.review, failed);
    assert.equal(saved.changes.at(-1).handoff, "Committed: portal edit denied");
    await h.scriptPlan({ ...saved, review: h.review() });
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("planning maps files in new and existing addons before creation", async t => {
    const h = await harness(t, { managed: true, beforeContract: true });
    const existing = path.join(h.repo, "existing");
    mkdirSync(existing);
    h.task.addons = [existing, path.join(h.repo, "addons/new_module")];
    const row = h.task.requirements[0];
    row.scope = [
        { area: "existing/controllers/main.py", guidelines: [controllerRule] },
        { area: "new_module/views/list.xml", guidelines: [viewRule] },
    ];
    assert.equal(await h.write(h.file, JSON.stringify(h.task)), undefined);
    assert.equal(existsSync(h.task.addons[1]), false);
    assert.equal(await h.editPlan("new_module/views/list.xml", "views/list.xml"), undefined);
    assert.match((await h.finish()).entries[0].content, /contract addon/);
});

test("assigned rules lead the rendered prompt and rotate across handoff, reload and review", async t => {
    const h = await harness(t, { count: 2, planning: true, configureTask(task) {
        task.requirements[0].scope = [{ area: "controllers/main.py", guidelines: [controllerRule] }];
        task.requirements[1].scope = [{ area: "views/loan.xml", guidelines: [viewRule] }];
    } });
    const { getCurrentSystemPrompt } = await import(new URL("./utils/transcript.js", ai));
    const input = [{ role: "system", timestamp: 1, content: "", sections: { preamble: "Pi", project_context: "AGENTS.md workspace" } }];
    const project = async (messages) => (await h.emit("context_with_system", { messages }))?.messages ?? messages;
    assert.doesNotMatch(getCurrentSystemPrompt(await project(input)), /Odoo implementation|write, edit or Bash/);
    await h.finish();
    const first = await project(input);
    const rendered = getCurrentSystemPrompt(first);
    assert.match(rendered, /^Odoo implementation/);
    assert.match(rendered, /Update callers.*Delete dead code, duplicate paths and speculative fallbacks/);
    assert.match(rendered, /Merge overlapping tests and delete obsolete ones/);
    assert.match(rendered, /report Blocked with the affected check and missing area/);
    assert.match(rendered, /hand off without changes if already compliant/);
    assert.ok(rendered.indexOf("Routes are methods") >= 0);
    assert.ok(rendered.indexOf("Routes are methods") < rendered.indexOf("AGENTS.md workspace"));
    assert.doesNotMatch(rendered, /## Record conventions|Read it when|Odoo planning/);
    assert.equal(getCurrentSystemPrompt(await project(first)), rendered);
    assert.equal(input[0].sections.odoo_assignment, undefined);
    await h.reload();
    assert.equal(getCurrentSystemPrompt(await project(input)), rendered);
    await h.turn("Handoff: controller verified");
    const next = await project(first);
    assert.ok(getCurrentSystemPrompt(next).includes(viewRule));
    for (const prompt of [rendered, getCurrentSystemPrompt(next)]) {
        assert.match(prompt, /^Odoo implementation.*Edit only the assigned behavior in the listed areas.*every acceptance check with minimal code.*Follow the Odoo guidelines/);
        assert.match(prompt, /Test distinct required behaviors.*Leave test execution and upgrade verification to managed review/);
        assert.doesNotMatch(prompt, /last resort|isolated test inside|Review owns test execution|hidden tests|odoo_test|odoo_verify|Extend existing tests first/i);
    }
    assert.doesNotMatch(getCurrentSystemPrompt(next), /## Record conventions|architecture.md/);
    assert.doesNotMatch(getCurrentSystemPrompt(next), /Routes are methods/);
    await h.turn("Handoff: form verified");
    const review = await project(next);
    const prompt = getCurrentSystemPrompt(review);
    assert.match(prompt, /^Odoo review/);
    assert.doesNotMatch(prompt, /Third identical failure/);
    assert.match(prompt, /Audit ALL business logic and tests.*unchanged files/);
    assert.match(prompt, /Match each acceptance check to observable evidence/);
    assert.match(prompt, /After saving initial verdicts, follow odoo-browser-tests.*describe_screenshot.*verify saved records/);
    assert.match(prompt, /odoo_migration prepare, upgrade and check from the shipped revision/);
    assert.match(prompt, /FAIL affected IDs for unjustified custom logic, dead code/);
    assert.match(prompt, /FAIL obsolete, duplicated or implementation-coupled tests/);
    assert.ok(prompt.includes(reviewText));
    assert.ok(prompt.indexOf(reviewText) < prompt.indexOf("AGENTS.md workspace"));
    assert.doesNotMatch(prompt, /\| Guideline \| Read it when|Odoo implementation/);
    assert.equal(getCurrentSystemPrompt(await project(review)), prompt);
    assert.equal(getCurrentSystemPrompt(await project(input)), prompt);
    const failed = h.review();
    failReview(failed);
    await h.saveReview(failed);
    await h.finish();
    assert.equal(getCurrentSystemPrompt(await project(review)), rendered);
});

test("one contract per Pi session, including after tree navigation and forks", async t => {
    const h = await harness(t, { managed: true, planning: true });
    assert.equal(h.dir, path.join(h.root, "tasks", "test-session"));
    assert.equal(existsSync(path.join(h.dir, "state.json")), false);
    const plan = () => h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const original = readFileSync(h.file, "utf8");
    const count = h.entries.length;
    h.ctx.sessionManager.getSessionId = () => "fork";
    await h.reload(false);
    await plan();
    assert.match(await h.write(h.file, "{}"), /another Pi session/);
    await assert.rejects(h.tools.odoo_confirm_plan({}), /Requires active planning/);
    assert.equal(await h.finish("completed", ""), undefined);
    assert.equal(h.entries.length, count);
    assert.equal(readFileSync(h.file, "utf8"), original);
    h.entries.length = 0;
    h.ctx.sessionManager.getSessionId = () => "test-session";
    await h.emit("session_tree");
    await plan();
    assert.match(await h.write(h.file, "{}"), /already has a contract/);
    h.ctx.sessionManager.getSessionId = () => "new-session";
    await h.reload(false);
    await plan();
    assert.equal(h.entries.at(-1).data.id, "new-session");
    assert.equal(await h.write(path.join(h.root, "tasks/new-session/requirements.json"), "{}"), undefined);
    assert.equal(readFileSync(h.file, "utf8"), original);
});

test("legacy task directories survive reload but cannot be adopted by clones", async t => {
    const h = await harness(t, { managed: true, planning: true });
    delete h.entries.at(-1).data.owner;
    h.ctx.sessionManager.getSessionId = () => "legacy-session";
    h.ctx.sessionManager.getHeader = () => ({ parentSession: "parent.jsonl" });
    await h.reload();
    assert.match(await h.write(h.file, "{}"), /another Pi session/);
    h.ctx.sessionManager.getHeader = () => ({});
    await h.reload();
    await h.finish();
    assert.equal(h.entries.at(-1).data.owner, "legacy-session");
    assert.equal(h.entries.at(-1).data.plan.file, h.file);
});

test("same-session reload preserves assignments, review and corrections", async t => {
    const h = await harness(t, { managed: true, planning: true, count: 2 });
    const state = () => h.entries.at(-1).data;
    await h.finish();
    await h.scriptPlan({ ...h.task, task: "Replace the accepted task" });
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
    await h.turn("Handoff: first verified");
    assert.deepEqual(state().work.pending, ["2"]);
    await h.reload();
    await h.turn("Handoff: second verified");
    assert.equal(state().reviewing, true);
    assert.equal(JSON.parse(readFileSync(path.join(h.dir, "progress.json"))).length, 2);
    await h.reload();
    const review = h.review();
    failReview(review, 1, "wrong permissions");
    assert.equal(await h.saveReview(review), undefined);
    assert.match((await h.finish()).entries.at(-1).content, /wrong permissions/);
    await h.reload();
    await h.turn("Handoff: fixed permissions");
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(state().task.status, "complete");
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
    h.entries.length = 0;
    await h.reload(false);
    assert.equal(h.entries.length, 0);
});

test("old planning session imports the actual draft even with a stale pinned digest", async t => {
    const h = await harness(t, { planning: true });
    const saved = h.entries.at(-1).data;
    saved.dispatch = true;
    saved.work = { pending: ["1"], failures: 0 };
    await h.scriptPlan(h.task);
    await h.reload();
    const dir = path.join(h.root, "tasks", h.entries.at(-1).data.id);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "requirements.json"))), h.task);
    assert.match((await h.finish()).entries.at(-1).content, /Requirement #1/);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
});

test("managed planning checks real commits, guideline anchors and unlinked drafts at acceptance", async t => {
    const h = await harness(t, { planning: true, managed: true });
    assert.match(await h.rejectDraft({ ...h.task, base: { ...h.task.base, commit: "0000000" } }), /base.commit/);
    const bad = structuredClone(h.task);
    bad.requirements[0].scope[0].guidelines = [guideline + "#unknown-section"];
    assert.match(await h.rejectDraft(bad), /Requirement 1.*unknown-section/);
    rmSync(h.file);
    symlinkSync(h.config, h.file);
    assert.match((await h.finish()).entries[0].content, /regular, unlinked/);
});

async function completedTask(t, count) {
    const h = await harness(t, { managed: true, planning: true, count });
    await h.implement();
    await h.saveReview(h.review());
    await h.finish();
    assert.equal(h.state().status, "complete");
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    return h;
}

test("revision replaces the only contract after validation and survives reload", async t => {
    const h = await completedTask(t, 2);
    const before = readFileSync(h.file, "utf8");
    assert.deepEqual(JSON.parse(readFileSync(h.draft)), h.task);
    assert.match(await h.write(h.file, "{}"), /draft.json/);
    await h.scriptPlan({ ...h.task, task: "unauthorized" });
    assert.deepEqual(JSON.parse(readFileSync(h.file)), JSON.parse(before));
    await h.write(h.draft, "{");
    assert.ok((await h.finish()).entries.at(-1).content.includes(h.draft));
    assert.deepEqual(JSON.parse(readFileSync(h.file)), JSON.parse(before));
    h.task.requirements[1].description += " Revised.";
    await h.scriptRevision(h.task);
    await h.reload();
    assert.match((await h.finish()).entries.at(-1).content, /Requirement #2/);
    assert.equal(existsSync(h.draft), false);
    assert.equal(existsSync(path.join(h.dir, "revisions")), false);
    assert.deepEqual(JSON.parse(readFileSync(h.file)), h.task);
    await h.reload();
    assert.equal((await h.turn("Handoff: revised")).entries.at(-1).customType, "review-gate");
});

test("reload stops on a missing or changed contract even with an old snapshot", async t => {
    const h = await harness(t, { managed: true, planning: true });
    await h.finish();
    const { digest } = h.entries.at(-1).data.plan;
    mkdirSync(path.join(h.dir, "revisions"));
    writeFileSync(path.join(h.dir, "revisions", digest + ".json"), JSON.stringify(h.task));
    for (const content of [null, "{", JSON.stringify({ ...h.task, task: "different" })]) {
        if (content === null) rmSync(h.file);
        else writeFileSync(h.file, content);
        await h.reload();
        assert.match(h.notices.at(-1), /Cannot restore the accepted contract/);
        assert.match(await h.write(h.file, "{}"), /Cannot restore/);
        assert.equal(await h.turn("Handoff: must not advance"), undefined);
        assert.equal(await h.finish(), undefined);
    }
});

test("4DX revision queues eight changed IDs, retains progress and reviews all fifteen", async t => {
    const h = await completedTask(t, 15);
    const progress = path.join(h.dir, "progress.json");
    const history = readFileSync(progress, "utf8");
    const changed = ["2", "3", "4", "6", "7", "9", "13", "15"];
    for (const row of h.task.requirements) {
        if (changed.includes(row.id)) row.checks.push("Verify the new target for " + row.id);
    }
    await h.scriptRevision(h.task);
    await h.reload();
    assert.match((await h.finish()).entries.at(-1).content, /Requirement #2 /);
    assert.deepEqual(h.entries.at(-1).data.work.pending, changed);
    assert.equal(readFileSync(progress, "utf8"), history);
    let step;
    for (const id of changed) step = await h.turn("Handoff: verified " + id);
    assert.equal(step.entries.at(-1).customType, "review-gate");
    assert.match(step.entries.at(-1).content, /sharing revised files: 1, 5, 8, 10, 11, 12, 14/);
    const partial = h.review();
    partial.results.verdicts = partial.results.verdicts.filter(row => changed.includes(row.id));
    await h.saveReview(partial);
    assert.match((await h.finish()).entries.at(-1).content, /missing requirement IDs: 1; 5; 8; 10; 11; 12; 14/);
    const fresh = h.review();
    fresh.results.verdicts[0].evidence = "Verified the unchanged outcome on the revised code.";
    await h.saveReview(fresh);
    await h.finish();
    assert.equal(h.state().status, "complete");
});

test("revision retains unfinished IDs and respects additions, removals and new order", async t => {
    const h = await harness(t, { managed: true, planning: true, count: 6 });
    await h.finish();
    for (const id of ["1", "2", "3", "4"]) await h.turn("Handoff: done " + id);
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    const [one, two, three, four, , six] = h.task.requirements;
    one.description += " Use the new deadline.";
    two.priority = "should";
    three.scope[0].guidelines.push(testRule);
    h.task.requirements = [three, six, two, { ...four, id: "7" }, one, four];
    await h.scriptRevision(h.task);
    assert.match((await h.finish()).entries.at(-1).content, /Requirement #6 /);
    assert.deepEqual(h.entries.at(-1).data.work.pending, ["6", "2", "7", "1"]);
});

test("guideline-only revision goes straight to independent review", async t => {
    const h = await completedTask(t, 2);
    h.task.requirements[0].scope[0].guidelines.push(testRule);
    await h.scriptRevision(h.task);
    assert.equal((await h.finish()).entries.at(-1).customType, "review-gate");
    assert.deepEqual(h.entries.at(-1).data.work.pending, []);
});

test("changed Git baseline invalidates every completion", async t => {
    const h = await completedTask(t, 3);
    execFileSync("git", ["-C", h.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--allow-empty", "-qm", "New baseline"]);
    h.task.base.commit = execFileSync("git", ["-C", h.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    await h.scriptRevision(h.task);
    await h.finish();
    assert.deepEqual(h.entries.at(-1).data.work.pending, ["1", "2", "3"]);
});

test("a pending correction retains its finding across a revision and reload", async t => {
    const h = await harness(t, { managed: true, planning: true, count: 3 });
    await h.implement();
    const failed = h.review();
    failReview(failed, 2, "Portal permission mismatch");
    await h.saveReview(failed);
    await h.finish();
    await h.emit("before_agent_start", { messageType: "user", prompt: injection });
    h.task.requirements[0].checks.push("Verify updated access.");
    await h.scriptRevision(h.task);
    await h.finish();
    assert.deepEqual(h.entries.at(-1).data.work.pending, ["1", "3"]);
    await h.reload();
    const step = await h.turn("Handoff: access verified");
    assert.match(step.entries.at(-1).content, /Requirement #3.*Portal permission mismatch/s);
});

test("implementation permits quick checks across reload and handoff", async t => {
    const h = await harness(t, { managed: true, planning: true, count: 2 });
    assert.equal(h.tools.odoo_test, undefined);
    const call = (toolName, action) => h.emit("tool_call", { toolName, input: { addons: [h.repo], action } });
    await h.finish();
    for (const step of [async () => {}, () => h.reload(), () => h.turn("Handoff: code ready")]) {
        await step();
        for (const name of ["odoo_module", "odoo_db", "odoo_server", "odoo_migration", "odoo_verify"]) {
            assert.equal((await call(name)).block, true);
        }
        assert.equal((await call("odoo_source", "upgrade_code")).block, true);
        for (const action of ["check-diff", "python-lint-diff", "js-format-all"]) {
            assert.equal(await call("odoo_source", action), undefined);
        }
        assert.equal(await call("odoo_shell"), undefined);
    }
    await h.turn("Handoff: done");
    assert.equal((await call("odoo_verify")).block, true);
    await h.saveReview(h.review());
    assert.equal(await call("odoo_verify"), undefined);
});

test("verification budget survives reload and verdict edits", async t => {
    const h = await harness(t, { managed: true, planning: true });
    writeFileSync(path.join(h.repo, "__manifest__.py"), "{}");
    h.commit();
    await h.implement();
    await h.saveReview(h.review());
    const input = { addons: [h.repo] };
    let launches = 0;
    h.exec = () => {
        launches++;
        return { code: 1, stderr: "registry failed" };
    };
    await assert.rejects(h.verify(input), /registry failed/);
    await h.reload();
    const revised = h.review();
    revised.results.verdicts[0].evidence = "Updated fixture inspection";
    await h.saveReview(revised);
    await assert.rejects(h.verify(input), /registry failed/);
    await assert.rejects(h.verify({ ...input, visual: true }), /registry failed/);
    assert.match((await h.emit("tool_call", { toolName: "odoo_verify", input })).reason, /limit of 3/);
    await assert.rejects(h.verify(input), /limit of 3/);
    assert.equal(launches, 3);
});
