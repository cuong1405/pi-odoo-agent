import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const source = stripTypeScriptTypes(readFileSync(new URL("../extensions/odoo-tools.ts", import.meta.url), "utf8"))
    .replace(/^import .* from "@earendil-works\/pi-ai";/m, "const StringEnum = v => v;")
    .replace(/^import .* from "@earendil-works\/pi-coding-agent";/m, "const truncateHead = content => ({content});")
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
        on: (name, handler) => { handlers[name] = handler; },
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
    h.start = async (messageType = "user", cwd = root, prompt = "", selectedTools = ["odoo_tools", "odoo_verify"]) => {
        const sections = { other: "preserve" };
        await handlers.before_agent_start({ messageType, prompt, systemPromptOptions: { selectedTools, sections } },
            { cwd, ui: { notify: msg => h.messages.push(msg) } });
        assert.equal(sections.other, "preserve");
        return sections.odoo_tools;
    };
    h.search = async params => (await h.tool.execute("id", params)).structuredContent;
    await handlers.session_start();
    return h;
}

test("planning gets the catalog before any tool call, then continuations reuse it", async t => {
    const h = await fixture(t);
    const first = await h.start();
    assert.match(first, /prefer Odoo's own commands and tools/);
    assert.match(first, /interactive tools.*Odoo guidelines.*flags or stdin.*Never ask the user/);
    assert.match(first, /\/tmp script.*framework APIs/);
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
    assert.equal(await h.start("user", "/elsewhere"), undefined);
    assert.equal(await h.start("user", h.root, "", []), undefined);
    assert.equal(h.calls.length, 0);
    h.fail = true;
    assert.match(await h.start("user", "/elsewhere", '<skill name="odoo-task-requirements" location="example">'), /missing dependency/);
    assert.equal(h.messages.length, 1);
    h.fail = false;
    assert.match(await h.start("custom", "/elsewhere"), /indexed by odoo_tools/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(h.tool.execute("id", {}, controller.signal), /abort/i);
});
