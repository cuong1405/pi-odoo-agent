import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";
import { injection, toolsSource } from "./task-scope.mjs";

const checkout = homedir() + "/src/odoo/odoo";
const source = toolsSource.replace("process.env.ODOO_SKILLS_DIR", JSON.stringify(checkout + "/skills"));
const extension = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

function fixture() {
    const tools = new Map();
    const handlers = new Map();
    const ctx = { cwd: homedir() + "/src/odoo", sessionManager: { getBranch: () => [] } };
    extension.default({
        registerTool(tool) {
            assert.ok(!tools.has(tool.name));
            tools.set(tool.name, tool);
        },
        on(name, handler) {
            handlers.set(name, handler);
            return () => handlers.delete(name);
        },
        exec: () => assert.fail("Tool registration and task startup must never scan the checkout"),
    });
    const emit = (name, event) => handlers.get(name)?.(event, ctx);
    const start = (prompt = injection, selectedTools = [...tools.keys()], customType) => {
        const sections = { other: "preserve" };
        emit("before_agent_start", {
            messageType: customType ? "custom" : "user", prompt, message: { customType },
            systemPromptOptions: { selectedTools, sections },
        });
        assert.equal(sections.other, "preserve");
        return sections.odoo_workflow;
    };
    const bash = command => emit("tool_call", { toolName: "bash", input: { command } });
    const steer = content => {
        emit("message_start", { message: { role: "user", content } });
        const messages = [];
        emit("context_with_system", { messages });
        return messages.at(-1)?.sections;
    };
    emit("session_start");
    return { tools, emit, start, bash, steer, ctx };
}

test("Pi registers only dedicated operations and starts without a lookup", () => {
    const h = fixture();
    assert.deepEqual([...h.tools.keys()].sort(), [
        "odoo_cloc", "odoo_db", "odoo_duplicate", "odoo_i18n", "odoo_js", "odoo_lifecycle", "odoo_mailgate", "odoo_module",
        "odoo_neutralize", "odoo_plot_distributions", "odoo_populate", "odoo_scaffold", "odoo_server",
        "odoo_shell", "odoo_test", "odoo_upgrade_code", "odoo_verify", "odoo_web",
    ]);
    for (const tool of h.tools.values()) {
        assert.equal(tool.executionMode, "sequential");
        assert.ok(tool.promptSnippet && tool.description);
        assert.doesNotMatch(tool.description, /odoo_tools/);
    }
    const shell = h.tools.get("odoo_shell");
    assert.match(shell.description, /Execute Odoo ORM operations/);
    assert.match(shell.description, /backend\/orm\.html/);
    assert.deepEqual(Object.keys(shell.parameters.properties).sort(), ["addon", "code", "user"]);
    assert.deepEqual(Object.keys(h.tools.get("odoo_mailgate").parameters.properties).sort(), ["addon", "message"]);
    const section = h.start();
    assert.match(section, /odoo_test.*\nRun odoo_verify/);
    assert.doesNotMatch(section, /odoo_tools|index|search|query/i);
    for (const custom of ["review-gate", "auto-recover"]) {
        assert.equal(h.start("", undefined, custom), section);
        assert.equal(h.bash("odoo-bin -u demo").block, true);
    }
});

test("recognized Odoo launches redirect to their operation without a search", () => {
    const h = fixture();
    h.start();
    for (const [command, expected] of [
        ["python3 -B ~/src/odoo/odoo/odoo-bin shell -d test_demo", "odoo_shell"],
        ["printf 'print(env.user)' | python3 -B odoo/odoo-bin shell -d test_demo", "odoo_shell"],
        ["env DEBUG=x python -m odoo shell", "odoo_shell"],
        ["bash -lc 'odoo-bin module list'", "odoo_module"],
        ["odoo-bin -u demo --test-tags /demo", "odoo_test"],
        ["./odoo-bin db drop test_demo", "odoo_db"],
        ["odoo-bin populate --blueprint demo", "odoo_populate"],
        ["odoo-bin duplicate --models res.partner", "odoo_duplicate"],
        ["odoo-bin neutralize -d test_demo", "odoo_neutralize"],
        ["odoo-bin cloc -p demo", "odoo_cloc"],
        ["odoo-bin scaffold demo", "odoo_scaffold"],
        ["python addons/mail/static/scripts/odoo-mailgate.py", "odoo_mailgate"],
        ["./addons/web/tooling/hooks/pre-commit", "odoo_js"],
        ["./odoo/addons/populate/scripts/plot_distributions.py", "odoo_plot_distributions"],
        ["odoo-bin server --http-port=8000", "odoo_server"],
        ["odoo-bin i18n export demo", "odoo_i18n"],
        ["python odoo/cli/upgrade_code.py", "odoo_upgrade_code"],
        ["cd addons/web/tooling && ./reload.sh", "odoo_web"],
        ["bash addons/web/tooling/enable.sh", "odoo_web"],
        ["npm run lint-diff", "odoo_js"],
        ["npm run format-staged", "odoo_js"],
        ["odoo-bin module uninstall demo --dry-run", "odoo_module"],
        ["odoo-bin module force-demo", "odoo_lifecycle"],
        ["python3 odoo/tests/test_module_operations.py -d test_demo uninstall demo", "odoo_lifecycle"],
        ["python3 extensions/odoo_tools/check_addon.py", "odoo_verify"],
        ["uv run ruff check example.py", "odoo_verify"],
        ["dropdb test_demo", "odoo_db"],
    ]) {
        const result = h.bash(command);
        assert.equal(result?.block, true, command);
        assert.ok(result.reason.includes(expected), command);
    }
    for (const command of [
        "odoo-bin --help",
        "odoo-bin shell --help",
        "cd ~/src/odoo/odoo && python3 setup/package.py",
        "timeout 30s python $HOME/src/odoo/odoo/addons/web/tooling/icons/generate_icons.py",
        "odoo-bin help",
    ]) {
        assert.equal(h.bash(command)?.block, true, command);
        assert.doesNotMatch(h.bash(command).reason, /odoo_tools/);
    }
    for (const command of ["odoo-bin db rename old new", "odoo-bin db duplicate old new", "odoo-bin deploy demo --db test_demo"]) {
        assert.match(h.bash(command).reason, /No matching single-addon operation/);
    }
});

test("source inspection and unrelated scripts have no discovery prerequisite", () => {
    const h = fixture();
    h.start();
    for (const command of [
        "git grep 'odoo-bin shell' -- addons",
        "rg 'test_.*' ~/src/odoo/log/suite.log",
        "cat addons/web/tooling/refresh.sh",
        "cd ~/src/odoo/odoo && git status --short",
        "python3 /tmp/task_report.py",
        "python3 -c 'import json; print(json.loads(\"1\"))'",
    ]) assert.equal(h.bash(command), undefined, command);
    for (const toolName of ["read", "edit", "write"]) {
        assert.equal(h.emit("tool_call", { toolName, input: { path: "/tmp/task_report.py" } }), undefined);
    }
});

test("ordinary prompts, disabled tools and unrelated continuations stay quiet", () => {
    const h = fixture();
    for (const prompt of ["Review this Odoo addon", "/skill:odoo-task-requirements", injection.replace("odoo-task-requirements", "odoo-review")]) {
        assert.equal(h.start(prompt), undefined);
        assert.equal(h.bash("odoo-bin shell"), undefined);
    }
    assert.equal(h.start(injection, []), undefined);
    assert.equal(h.bash("odoo-bin shell"), undefined);
    h.start();
    assert.equal(h.start("", undefined, "other"), undefined);
    assert.equal(h.bash("odoo-bin shell"), undefined);
});

test("steering, reload and tree changes follow the latest user prompt", () => {
    const h = fixture();
    h.start("Explain this");
    assert.match(h.steer([{ type: "text", text: injection }]).odoo_workflow, /odoo_verify/);
    assert.equal(h.bash("odoo-bin shell").block, true);
    h.start();
    assert.deepEqual(h.steer("Explain this"), { odoo_workflow: null });
    assert.equal(h.bash("odoo-bin shell"), undefined);
    const user = content => ({ type: "message", message: { role: "user", content } });
    h.ctx.sessionManager.getBranch = () => [user(injection), user("Explain this")];
    h.emit("session_start");
    assert.equal(h.start("", undefined, "review-gate"), undefined);
    h.ctx.sessionManager.getBranch = () => [user(injection)];
    h.emit("session_tree");
    assert.equal(h.bash("odoo-bin shell"), undefined);
    assert.match(h.start("", undefined, "auto-recover"), /odoo_verify/);
    assert.equal(h.bash("odoo-bin shell").block, true);
});
