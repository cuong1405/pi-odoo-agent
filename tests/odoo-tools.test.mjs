import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { injection, withTaskScope } from "./task-scope.mjs";

const source = withTaskScope(stripTypeScriptTypes(readFileSync(new URL("../extensions/odoo-tools.ts", import.meta.url), "utf8")))
    .replace(/^import .* from "@earendil-works\/pi-ai";/m, "const StringEnum = v => v;")
    .replace(/^import .* from "@earendil-works\/pi-coding-agent";/m, `
        const truncateHead = content => ({content});
        const isToolCallEventType = (name, event) => event.toolName === name;
    `)
    .replace('import { Type } from "typebox";', 'const Type = new Proxy({}, {get: () => () => ({})});');

async function fixture(t) {
    const root = mkdtempSync(path.join(tmpdir(), "pi-tools-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const checkout = path.join(root, "odoo");
    const lint = "odoo/addons/test_lint/tests/";
    const files = {
        "addons/web/tooling/enable.sh": "exit 1",
        "addons/web/tooling/hooks/pre-commit": "#!/bin/bash\nexit 1",
        "addons/web/tooling/_package.json": '{"scripts":{"lint-diff":"eslint"}}',
        "setup/odoo": "#!/usr/bin/python3",
        "setup/start.py": "if __name__ == '__main__': pass",
        "odoo/tools/convert.py": "",
        "addons/sample/models/foo.py": "",
        "addons/sample/cli/hello.py": "",
        [lint + "__init__.py"]: "from . import test_rules",
        [lint + "test_rules.py"]: "class Example:\n    def test_result(self): pass\n",
        [lint + "test_orphan.py"]: "class Other:\n    def test_ignored(self): pass\n",
    };
    for (const [file, content] of Object.entries(files)) {
        const name = path.join(checkout, file);
        mkdirSync(path.dirname(name), { recursive: true });
        writeFileSync(name, content);
    }
    const src = source.replace("process.env.ODOO_SKILLS_DIR", JSON.stringify(path.join(checkout, "skills")));
    const ext = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
    const h = { root, calls: [], messages: [], revision: "a".repeat(40) };
    const handlers = {};
    ext.default({
        on: (name, handler) => { handlers[name] = handler; return () => { delete handlers[name]; }; },
        registerTool: tool => { h.tool = tool; },
        async exec(cmd, args, opts) {
            h.calls.push([cmd, ...args]);
            assert.equal(opts.cwd, checkout);
            let stdout;
            if (cmd === "git" && args[0] === "rev-parse") stdout = h.revision;
            else if (cmd === "git" && args[0] === "ls-files") stdout = Object.keys(files).join("\0");
            else if (cmd === "git" && args.includes("--all-match")) stdout = "odoo/tools/convert.py\0";
            else if (cmd === "git" && args[0] === "grep") stdout = ["addons/web/tooling/hooks/pre-commit", "setup/odoo", "setup/start.py"].join("\0");
            else {
                assert.equal(cmd, path.join(root, ".venv/bin/python"));
                assert.deepEqual(args, ["-B", "odoo-bin", "--addons-path=addons", "help"]);
                if (h.fail) return { code: 1, stderr: "missing dependency" };
                stdout = "Available commands:\n    hello    Say hello\n";
            }
            return { stdout, stderr: "", code: 0 };
        },
    });
    h.start = async (messageType = "user", cwd = root, prompt = injection, selectedTools = ["odoo_tools", "odoo_verify"], customType = "review-gate") => {
        const sections = { other: "preserve" };
        h.rules = {};
        await handlers.before_agent_start({ messageType, prompt, message: { customType },
            systemPromptOptions: { selectedTools, sections, toolGuidelines: h.rules } },
            { cwd, ui: { notify: msg => h.messages.push(msg) } });
        assert.equal(sections.other, "preserve");
        return sections.odoo_tools;
    };
    h.emit = (name, event = {}, branch = []) => handlers[name]?.(event, {
        cwd: "/home/ubuntu/src/odoo", sessionManager: { getBranch: () => branch },
    });
    h.call = (toolName, input) => h.emit("tool_call", { toolName, input });
    h.bash = command => h.call("bash", { command });
    h.search = async params => {
        const result = await h.tool.execute("id", params);
        await h.emit("tool_result", { ...result, toolName: h.tool.name, input: params, isError: false });
        return result.structuredContent;
    };
    await h.emit("session_start");
    return h;
}

test("planning gets the catalog before any tool call, then continuations reuse it", async t => {
    const h = await fixture(t);
    const first = await h.start();
    assert.ok(h.rules.odoo_tools.every(rule => rule.includes("odoo_tools")));
    assert.match(h.rules.odoo_tools.join(" "), /native commands.*custom scripting.*Odoo APIs/);
    assert.match(first, /interactive tools.*Odoo guidelines.*flags or stdin.*Never ask the user/);
    assert.match(first, /cli, shell, script, lint/);
    assert.doesNotMatch(first, /hello|odoo_verify|ruff\.toml|enable\.sh|eslint/i);
    assert.equal(await h.start("custom"), first);
    assert.equal((await h.search({})).counts.python, 7);
    const scans = () => h.calls.filter(([, arg]) => arg === "ls-files").length;
    assert.equal(scans(), 1);
    h.revision = "b".repeat(40);
    assert.match(await h.start(), /bbbbbbbbbbbb/);
    assert.equal(scans(), 2);
    await h.search({ refresh: true });
    assert.equal(scans(), 3);
});

test("custom scripting requires a completed query, including when no native tool matches", async t => {
    const h = await fixture(t);
    await h.start();
    const script = () => h.call("write", { path: "/tmp/check.py", content: "print(1)" });
    assert.match(script().reason, /odoo_tools.*query/);
    await h.search({});
    await h.search({ kind: "cli", query: "  " });
    await h.emit("tool_result", {
        toolName: "odoo_tools", input: { query: "check" }, isError: true, structuredContent: { revision: h.revision },
    });
    await h.call("odoo_tools", { query: "check" });
    assert.equal(script().block, true, "a parallel tool call must wait for the result");
    assert.equal((await h.search({ query: "unavailable-operation" })).total, 0);
    assert.equal(script(), undefined);
    assert.equal(h.bash("python3 /tmp/check.py"), undefined);
    await h.start("custom");
    assert.equal(script(), undefined, "autonomous review should reuse discovery");
    assert.match(await h.start("custom", h.root, "", undefined, "auto-recover"), /indexed by odoo_tools/);
    assert.equal(script(), undefined, "recovery should reuse the interrupted task's search");
    h.revision = "c".repeat(40);
    await h.start("custom");
    await h.emit("tool_result", {
        toolName: "odoo_tools", input: { query: "check" }, isError: false, structuredContent: { revision: "a".repeat(40) },
    });
    assert.equal(script().block, true);
    await h.search({ query: "convert_xml_import", source: true });
    assert.equal(script(), undefined);
    await h.start("user");
    assert.equal(script().block, true);
});

test("temporary scripts and inline interpreters require discovery, native workflows stay available", async t => {
    const h = await fixture(t);
    await h.start();
    for (const command of [
        "python3 -c 'print(1)'",
        "cd /tmp && ~/src/odoo/.venv/bin/python -B - <<'PY'\nprint(1)\nPY",
        "env DEBUG=1 python3 <<'PY'\nprint(1)\nPY",
        "printf 'print(1)' | python3 -B",
        "python3 < /tmp/check.py",
        "node -e 'console.log(1)'",
        "node -p 'process.cwd()'",
        "git grep -q sample || python3 -c 'print(1)'",
        "cat > /tmp/repro.py <<'PY'\nprint(1)\nPY",
        "printf 'echo 1' | tee /tmp/repro.sh",
        "bash \"/tmp/test script.sh\"",
        "python3 $TMPDIR/test.py",
        "/tmp/test.sh",
    ]) assert.equal(h.bash(command)?.block, true, command);
    assert.equal(h.call("edit", { path: "@/tmp/repro.py", edits: [] }).block, true);
    assert.equal(h.call("write", { path: "/var/tmp/tool", content: "#!/bin/sh\necho ok" }).block, true);
    for (const command of [
        "git grep 'python3 -c' -- addons",
        "git grep -q sample || git status --short",
        "rg 'test_.*' ~/src/odoo/log/suite.log",
        "sed -n '1,5p' /tmp/repro.py",
        "python3 -B ~/src/odoo/odoo/odoo-bin shell -c config/odoo.conf -d test_demo",
        "printf 'print(env.user)' | python3 -B odoo/odoo-bin shell -d test_demo",
        "python3 -B odoo/odoo-bin -c config/odoo.conf -d test_demo -u demo --test-tags /demo",
        "bash addons/web/tooling/refresh.sh",
        `bash ${h.root}/odoo/addons/web/tooling/enable.sh`,
        "git status && git diff -- addons/demo/models/demo.py",
    ]) assert.equal(h.bash(command), undefined, command);
    assert.equal(h.call("read", { path: "/tmp/repro.py" }), undefined);
    assert.equal(h.call("write", { path: "/tmp/data.json", content: "{}" }), undefined);
    assert.equal(h.call("write", { path: "addons/demo/tests/test_send.py", content: "" }), undefined);
    assert.equal(h.call("odoo_verify", { addon: "addons/demo" }), undefined);
});

test("steered tasks, reload and tree changes respect the Odoo session boundary", async t => {
    const h = await fixture(t);
    const script = () => h.bash("python3 -c 'print(1)'");
    const message = { role: "user", content: [{ type: "text", text: injection }] };
    await h.start("user", "/elsewhere", "Help");
    assert.equal(script(), undefined);
    await h.emit("message_start", { message });
    assert.equal(script().block, true);
    await h.search({ query: "hello" });
    assert.equal(script(), undefined);
    await h.emit("session_start", {}, [{ type: "message", message }]);
    await h.start("custom", "/elsewhere");
    assert.equal(script().block, true);
    await h.emit("session_tree");
    await h.start("user", "/elsewhere", "Help");
    assert.equal(script(), undefined);
    await h.start();
    await h.start("user", h.root, injection, []);
    assert.equal(script(), undefined);
});

test("script discovery includes hooks, non-executables, registered addon commands and pagination", async t => {
    const h = await fixture(t);
    const first = await h.search({ kind: "shell", limit: 1 });
    assert.equal(first.items[0].file, "addons/web/tooling/enable.sh");
    assert.equal((await h.search({ kind: "shell", offset: first.next })).items[0].file, "addons/web/tooling/hooks/pre-commit");
    assert.equal((await h.search({ kind: "script" })).total, 2);
    assert.equal((await h.search({ kind: "cli", query: "HELLO" })).items[0].file, "addons/sample/cli/hello.py");
    assert.equal((await h.search({ kind: "lint" })).total, 1);
    assert.equal((await h.search({ query: "example result" })).total, 1);
    assert.equal((await h.search({ query: "not-found" })).total, 0);
    assert.equal((await h.search({ kind: "npm" })).total, 1);
    assert.equal((await h.search({ query: "def --option", source: true })).items[0].file, "odoo/tools/convert.py");
    assert.deepEqual(h.calls.at(-1).slice(-5), ["-e", "def", "-e", "--option", "--"]);
});

test("unrelated sessions and disabled tools stay quiet, startup errors recover", async t => {
    const h = await fixture(t);
    assert.equal(await h.start("user", "/elsewhere", "Help"), undefined);
    assert.equal(await h.start("user", h.root, injection, []), undefined);
    assert.equal(h.calls.length, 0);
    h.fail = true;
    assert.match(await h.start("user", "/elsewhere", injection), /missing dependency/);
    assert.equal(h.messages.length, 1);
    h.fail = false;
    assert.match(await h.start("custom", "/elsewhere"), /indexed by odoo_tools/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(h.tool.execute("id", {}, controller.signal), /abort/i);
});

test("plain workspace prompts never index, inject rules or demand discovery", async t => {
    const h = await fixture(t);
    assert.equal(h.tool.promptGuidelines, undefined);
    for (const prompt of [
        "Review this Odoo addon", "Read odoo-task-requirements", "/skill:odoo-task-requirements",
        injection.split("\n")[0], injection.replace("odoo-task-requirements", "odoo-review"),
    ]) {
        assert.equal(await h.start("user", h.root, prompt), undefined);
        assert.deepEqual(h.rules, {});
        assert.equal(h.bash("python3 -c 'print(1)'"), undefined);
    }
    assert.equal(h.calls.length, 0);
    assert.equal((await h.search({ query: "hello", kind: "cli" })).total, 1);
    await h.start();
    assert.equal(h.bash("python3 /tmp/check.py").block, true, "voluntary discovery is outside the task");
    const calls = h.calls.length;
    assert.equal(await h.start("user", h.root, "What changed?"), undefined);
    assert.equal(await h.start("custom", h.root, "", undefined, "auto-recover"), undefined);
    assert.equal(h.calls.length, calls);
    assert.deepEqual(h.rules, {});
    assert.equal(h.call("write", { path: "/tmp/example.py", content: "print(1)" }), undefined);
});

test("plain steering removes the active rules and reload uses only the latest user prompt", async t => {
    const h = await fixture(t);
    const catalog = await h.start();
    const rules = ["- Preserve this rule", ...h.rules.odoo_tools.map(rule => "- " + rule)].join("\n");
    const messages = [{ role: "system", sections: { rules, odoo_tools: catalog } }];
    const plain = { role: "user", content: "What time is it?" };
    await h.emit("message_start", { message: plain });
    await h.emit("context_with_system", { messages });
    assert.deepEqual(messages.at(-1).sections, { rules: "- Preserve this rule", odoo_tools: null });
    assert.equal(h.bash("python3 /tmp/check.py"), undefined);
    const branch = [injection, plain.content].map(content => ({ type: "message", message: { role: "user", content } }));
    await h.emit("session_start", {}, branch);
    assert.equal(await h.start("custom"), undefined);
    assert.equal(h.bash("python3 /tmp/check.py"), undefined);
    await h.emit("message_start", { message: branch[0].message });
    await h.emit("context_with_system", { messages });
    assert.match(messages.at(-1).sections.odoo_tools, /indexed by odoo_tools/);
    assert.equal(h.bash("python3 /tmp/check.py").block, true);
});
