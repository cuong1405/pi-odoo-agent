import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agent, ai, injection, operationInput, toolsSource, validateToolArguments } from "./task-scope.mjs";

const checkout = homedir() + "/src/odoo/community";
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

test("Pi serializes the Odoo tools alongside its built-ins with and without strict generation", async () => {
    const { loadExtensions } = await import(new URL("./core/extensions/loader.js", agent));
    const { createCodingTools, wrapRegisteredTools } = await import(agent);
    const { convertResponsesTools } = await import(new URL("./api/openai-responses-shared.js", ai));
    const root = fileURLToPath(new URL("../", import.meta.url));
    const { extensions, errors } = await loadExtensions([
        root + "extensions/odoo-tools.ts", root + "extensions/require-review-gate.ts",
    ], root);
    assert.deepEqual(errors, []);
    const registered = wrapRegisteredTools([...extensions[0].tools.values()], {});
    assert.equal(registered.length, 10);
    const tools = [...createCodingTools(root), ...registered];
    const strict = convertResponsesTools(tools);
    const fallback = convertResponsesTools(tools, { supportsStrictMode: false });
    for (const [i, tool] of tools.entries()) {
        const { parameters } = strict[i];
        assert.equal(strict[i].strict, true, tool.name);
        assert.deepEqual(parameters.required, Object.keys(parameters.properties));
        assert.equal(parameters.additionalProperties, false);
        assert.equal(fallback[i].strict, undefined);
        assert.deepEqual(fallback[i].parameters, tool.parameters);
        if (!tool.name.startsWith("odoo_")) continue;
        assert.equal(parameters.properties.addons.type, "array");
        assert.equal(parameters.properties.addons.items.type, "string");
        assert.ok(!Object.hasOwn(parameters.properties, "addon"));
        assert.ok(!Object.hasOwn(parameters.properties, "addons_path"), tool.name);
        assert.doesNotMatch(JSON.stringify(tool.parameters), /"(dependencies|if|then|else|anyOf|oneOf|allOf|not|~optional)":/);
        for (const field of Object.values(tool.parameters.properties)) assert.ok(field.description, tool.name);
    }
});

function schemaChecks() {
    const { tools } = fixture();
    return (name, fields, valid = true) => {
        const defaults = name === "odoo_test" ? { mode: "run", selector: ":TestLoan" } : {};
        const args = { addons: ["/srv/addons/loan"], ...defaults, ...fields };
        const tool = tools.get(name);
        const grouped = tool.parameters.properties.args;
        if (grouped && name === "odoo_i18n" && typeof args.language === "string") args.language = [args.language];
        const check = () => operationInput(name, grouped ? args : validateToolArguments(tool, { name, arguments: args }));
        const message = name + " " + JSON.stringify(fields);
        if (valid) assert.deepEqual(check(), fields, message);
        else assert.throws(check, err => err.constructor === Error, message);
    };
}

test("Pi enforces every action's required and allowed fields, including explicit false and zero", () => {
    const check = schemaChecks();
    const actions = JSON.parse(readFileSync(new URL("../extensions/odoo_tools/actions.json", import.meta.url)));
    const samples = {
        with_demo: false, skip_auto_install: false, load_language: ["vi_VN"], i18n_overwrite: false,
        pre_upgrade_scripts: ["migrations/pre.py"], dry_run: false, outdated: false, disposable: false,
        verbose: false, paths: ["models"], template: "default", script: "migration.py", from: "19.0", to: "20.0", glob: "**/*.xml",
        country: "VN", no_filestore: false, archive: "loan.zip", neutralize: false, move: false, stdout: false,
        dev: ["qweb"], debug: ["odoo.http"], max_cron_threads: 0,
        log_handler: ["odoo.http:DEBUG"], log_level: "debug", limit_time_real: 0,
        blueprint: "loan.demo", seed: 0, scale: 0.1, jobs: "auto", session: 7, profile: false,
        models: ["res.partner"], factors: [2], sep: "_", language: "vi", file: ["i18n/vi.po"], overwrite: false,
    };
    const { tools } = fixture();
    for (const [name, spec] of Object.entries(actions)) {
        const { properties } = tools.get(name).parameters;
        const fields = [...new Set(Object.values(spec).flatMap(rule => rule.split(" ").filter(Boolean).flatMap(field => field.replace(/^\?/, "").split("|"))))];
        const values = { ...samples, format: name === "odoo_db" ? "zip" : "po" };
        for (const [action, rule] of Object.entries(spec)) {
            if (name === "odoo_i18n") values.language = action === "import" ? "vi" : ["vi"];
            const keys = rule.split(" ").filter(Boolean);
            const required = keys.filter(k => !k.startsWith("?") && !k.includes("|"));
            const base = { action, ...Object.fromEntries(required.map(k => [k, values[k]])) };
            if (action === "upgrade_code") base.from = "19.0";
            check(name, base);
            for (const key of required) {
                const missing = { ...base };
                delete missing[key];
                check(name, missing, false);
            }
            for (const key of fields) {
                assert.ok(key in values, key);
                const call = { ...base, [key]: values[key] };
                if (action === "upgrade_code" && key === "script") delete call.from;
                check(name, call, keys.some(k => k.replace(/^\?/, "").split("|").includes(key)));
            }
            assert.ok(properties.args.description.split("\n").some(line => line.split(" ")[0] === action));
        }
    }
});

test("the workflow guide includes a valid Pi example for each tool", () => {
    const { tools } = fixture();
    const guide = readFileSync(new URL("../docs/odoo-workflow.md", import.meta.url), "utf8");
    const examples = new Map([...guide.matchAll(/^\| `(odoo_\w+)` \| .* \| `(\{.*\})` \|$/gm)]
        .map(([, name, json]) => [name, JSON.parse(json)]));
    for (const tool of tools.values()) {
        assert.ok(examples.has(tool.name), tool.name);
        const args = { addons: ["/srv/addons/loan"], ...examples.get(tool.name) };
        const parsed = validateToolArguments(tool, { name: tool.name, arguments: args });
        assert.deepEqual(parsed, args, tool.name);
        if (!tool.parameters.properties.args) operationInput(tool.name, parsed);
    }
});

test("odoo_test requires addons, selector and mode", () => {
    const tool = fixture().tools.get("odoo_test");
    const parse = fields => validateToolArguments(tool, {
        name: tool.name, arguments: { addons: ["/srv/addons/loan"], ...fields },
    });
    assert.deepEqual(tool.parameters.required.slice().sort(), ["addons", "mode", "selector"]);
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["addons", "mode", "selector"]);
    for (const invalid of [{ addons: undefined }, { addons: [] }, { selector: undefined }, { selector: "" },
        { selector: " " }, { mode: undefined }, { mode: null }, { selector: null }]) {
        assert.throws(() => operationInput(tool.name, parse({ selector: ":TestLoan", mode: "run", ...invalid })), JSON.stringify(invalid));
    }
    assert.throws(() => parse({
        mode: "run", selector: ":TestCrmProjectTask", tag: "standard",
        file: "tests/test_crm_project_task.py", test_tags: [":TestCrmProjectTask"],
    }), /Validation failed/);
    for (const selector of ["standard", "*", "/loan", "slow", "tests/test_loan.py", "standard:TestLoan",
        ":TestLoan.test_confirm,:TestPayment.test_fee", ":TestLoan,:TestPayment",
        ":TestLoan,:TestPayment.test_fee", ":TestLoan,-slow", ":hoot", "TestLoan"]) {
        assert.throws(() => operationInput(tool.name, parse({ mode: "run", selector })), /one Python class/);
    }
    for (const mode of ["run", "install", "upgrade"]) {
        assert.deepEqual(operationInput(tool.name, parse({ mode, selector: ":TestLoan" })), { mode, selector: "TestLoan" });
        for (const selector of [":TestLoan.test_confirm", ":TestLoan.test_confirm,:TestLoan.test_cancel",
            ":TestRoutes.test_home", ":TestTour.test_checkout"]) {
            assert.deepEqual(operationInput(tool.name, parse({ mode, selector })), { mode, selector: selector.replaceAll(":", "") });
        }
        for (const selector of ["hoot/loan[@loan/form]", "hoot/loan[@loan/form/submit,@loan/form/cancel]"]) {
            assert.deepEqual(operationInput(tool.name, parse({ mode, selector })), { mode, selector });
        }
    }
    for (const selector of ["hoot", "hoot/loan", "hoot/loan[@loan]", "hoot/web[@web/core]",
        "hoot/loan[@web/core]", "hoot/loan[@loan/form/save,@loan/list/open]", "hoot/loan[@loan/form,-@web]"]) {
        assert.throws(() => operationInput(tool.name, parse({ mode: "run", selector })), /HOOT/);
    }
});

test("shell and verification accept strict-schema placeholders without losing explicit options", () => {
    const { tools } = fixture();
    const parse = (name, fields) => operationInput(name, validateToolArguments(tools.get(name), {
        name, arguments: { addons: ["/srv/addons/loan"], ...fields },
    }));
    const shell = { code: "print(env.uid)", log_level: "info" };
    assert.deepEqual(parse("odoo_shell", { ...shell, user: "", debug: [], log_handler: [] }), shell);
    assert.deepEqual(parse("odoo_shell", { ...shell, user: "base.user_demo", debug: [], log_handler: [] }),
        { ...shell, user: "base.user_demo" });
    const verify = { visual: false, log_level: "test", limit_time_real: 0 };
    assert.deepEqual(parse("odoo_verify", { ...verify, port: 0, screencasts: "", screenshots: "", log_handler: [] }), verify);
    assert.deepEqual(parse("odoo_verify", { ...verify, port: 8079, screencasts: "/tmp/video", log_handler: [] }),
        { ...verify, port: 8079, screencasts: "/tmp/video" });
});

test("Pi enforces native modes, filters and incompatible combinations before execution", () => {
    const check = schemaChecks();
    for (const [tool, calls] of Object.entries({
        odoo_module: [
            { action: "upgrade", dry_run: true, outdated: true },
            { action: "install", with_demo: true, skip_auto_install: true, load_language: ["vi_VN", "fr_FR"] },
            { action: "upgrade", pre_upgrade_scripts: ["pre.py"], load_language: ["fr_FR"], i18n_overwrite: true },
        ],
        odoo_source: [{ action: "upgrade_code", script: "migration.py", glob: "**/*.xml", dry_run: true }],
        odoo_test: [
            { mode: "run", selector: "hoot/loan[@loan/form]" },
        ],
        odoo_db: [{ action: "dump", format: "zip", no_filestore: true }],
        odoo_populate: [{ action: "duplicate", models: ["res.partner", "loan.loan"], factors: [2, 1] }],
        odoo_i18n: [
            { action: "export", format: "csv", language: ["fr", "vi"] },
            { action: "import", file: ["i18n/fr.po", "i18n/fr.csv"], language: "fr", overwrite: true },
        ],
        odoo_shell: [{ code: "import odoo\nprint(env.user)", user: "base.user_demo", debug: ["odoo.sql_db"] }],
        odoo_migration: [{ action: "prepare", code: "pass" }, { action: "upgrade" }, { action: "check", code: "assert env.company" }],
        odoo_verify: [{ visual: true, port: 8069 }],
    })) for (const call of calls) check(tool, call);
    for (const [tool, calls] of Object.entries({
        odoo_module: [
            { action: "install", dry_run: true, with_demo: false },
            { action: "upgrade", outdated: true, skip_auto_install: false },
            { action: "uninstall", dry_run: true, disposable: false },
            { action: "upgrade", pre_upgrade_scripts: ["../bad.py"] },
        ],
        odoo_test: [
            { port: 8069 }, { debug: ["odoo.http"] }, { log_handler: ["odoo.http:DEBUG"] },
            { log_level: "info" }, { limit_time_real: 120 }, { screenshots: "/tmp" }, { screencasts: "/tmp" },
            { visual: true }, { mode: "registry" }, { mode: "suite" }, { mode: "standalone" },
            { selector: "hoot", tag: "standard" }, { tag: "bad/tag" }, { test_tags: "a,b" },
            { file: "tests/test_loan.py", tag: "*" }, { selector: "TestLoan", test_tags: "slow" },
            { selector: "tests/../test_loan.py" }, { selector: "tags::TestLoan.test_confirm" }, { selector: "bad/tag/path" },
            { selector: "TestLoan" }, { selector: "TestLoan.test_confirm" }, { selector: ":TestLoan,TestPayment" },
            { selector: "TestLoan.test_confirm,TestLoan.test_cancel" }, { selector: ":TestLoan," }, { debug: ["invalid logger"] },
        ],
        odoo_source: [
            { action: "upgrade_code" }, { action: "upgrade_code", script: "a.py", from: "19" },
            { action: "upgrade_code", script: "a.py", to: "20" }, { action: "upgrade_code", from: "19", glob: "../*" },
            { action: "format-staged" }, { action: "lint-diff" }, { action: "format-all" },
        ],
        odoo_db: [{ action: "dump", format: "dump", no_filestore: true }],
        odoo_populate: [
            { action: "generate", blueprint: "loan.demo", jobs: "0" },
            { action: "generate", blueprint: "loan.demo", scale: 0 },
            { action: "duplicate", models: [], factors: [1] },
            { action: "resume", session: 0 },
        ],
        odoo_server: [{ action: "start", port: 8069 }, { action: "start", max_cron_threads: -1 }, { action: "stop", max_cron_threads: 0 }],
        odoo_i18n: [
            { action: "import", language: ["vi", "fr"], file: "i18n/vi.po" },
            { action: "import", language: ["vi"], file: ["i18n/vi.po", "../fr.po"] },
            { action: "loadlang", language: ["vi", "invalid"] },
            { action: "export", format: "csv" }, { action: "export", format: "csv", language: ["vi", "pot"] },
        ],
        odoo_shell: [{}, { code: "pass", user: " " }, { code: "pass", user: "invalid" }, { code: "pass", debug: [""] },
            { code: "  " }, { code: "print(0)\0" }, { code: "pass", action: "read" }],
        odoo_migration: [{ action: "prepare" }, { action: "upgrade", code: "pass" }, { action: "check", code: " " }],
        odoo_verify: [{ database: "test_loan" }, { port: -1 }, { port: 65536 }, { log_handler: [""] }],
    })) for (const call of calls) check(tool, call, false);
});

test("Pi registers only dedicated operations and starts without a lookup", () => {
    const h = fixture();
    assert.deepEqual([...h.tools.keys()].sort(), [
        "odoo_db", "odoo_i18n", "odoo_migration", "odoo_module", "odoo_populate", "odoo_server",
        "odoo_shell", "odoo_source", "odoo_test", "odoo_verify",
    ]);
    for (const tool of h.tools.values()) {
        assert.equal(tool.executionMode, "sequential");
        assert.equal(tool.exposure, "direct");
        assert.ok(tool.promptGuidelines.some(rule => rule.includes(tool.name)));
        assert.ok(tool.promptSnippet && tool.description);
        assert.doesNotMatch(tool.description, /odoo_tools/);
    }
    const shell = h.tools.get("odoo_shell");
    assert.match(shell.description, /Odoo ORM/);
    assert.match(shell.description, /roll back/);
    assert.deepEqual(Object.keys(shell.parameters.properties).sort(), ["addons", "code", "debug", "log_handler", "log_level", "user"]);
    for (const [tool, actions] of Object.entries({
        odoo_populate: ["prepare", "generate", "resume", "duplicate"],
        odoo_i18n: ["loadlang", "import", "export"],
        odoo_db: ["init", "dump", "load", "neutralize", "drop"],
        odoo_module: ["status", "list", "install", "upgrade", "reinit", "uninstall", "force-demo"],
        odoo_server: ["start", "stop"],
        odoo_source: ["cloc", "scaffold", "upgrade_code", "check-diff", "python-lint-diff", "python-lint-all", "python-format-diff", "python-format-all", "js-lint-diff", "js-lint-all", "js-format-diff", "js-format-all"],
    })) {
        const { properties } = h.tools.get(tool).parameters;
        assert.deepEqual(Object.keys(properties).sort(), ["action", "addons", "args"]);
        assert.deepEqual(properties.action.enum, actions);
    }
    const section = h.start();
    assert.match(section, /absolute addon directories.*Omit empty args/);
    assert.doesNotMatch(section, /test|implement|planning|review/i);
    assert.doesNotMatch(section, /odoo-review|odoo_verify/);
    assert.doesNotMatch(section, /check-diff|action=|mode=|selector=/);
    for (const tool of h.tools.values()) {
        assert.doesNotMatch(tool.promptGuidelines.join(" "), /check-diff|action=|mode=|selector=/);
    }
    assert.doesNotMatch(section, /odoo_tools|index|search|query/i);
    for (const custom of ["task-resume", "review-gate", "auto-recover"]) {
        assert.equal(h.start("", undefined, custom), section);
        assert.equal(h.bash("odoo-bin -u demo").block, true);
    }
});

test("Odoo skills refer to registered tools", () => {
    const { tools } = fixture();
    for (const file of ["browser-tests", "task-requirements", "verification"].map(
        skill => `skills/odoo-${skill}/SKILL.md`,
    )) {
        const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
        const names = new Set([...source.matchAll(/`(odoo_\w+)`/g)].map(match => match[1]));
        for (const name of names) assert.ok(tools.has(name), `${file} names unknown tool ${name}`);
        assert.doesNotMatch(source, /setup_odoo_checks\.sh/);
    }
});

test("recognized Odoo launches redirect to their operation without a search", () => {
    const h = fixture();
    h.start();
    for (const [command, expected] of [
        ["python3 -B ~/src/odoo/community/odoo-bin shell -d test_demo", "odoo_shell"],
        ["printf 'print(env.user)' | python3 -B community/odoo-bin shell -d test_demo", "odoo_shell"],
        ["env DEBUG=x python -m odoo shell", "odoo_shell"],
        ["bash -lc 'odoo-bin module list'", "odoo_module"],
        ["odoo-bin -u demo --test-tags /demo", "odoo_test"],
        ["odoo-bin module upgrade populate", "odoo_module"],
        ["odoo-bin --reinit demo", "odoo_module"],
        ["odoo-bin --addons-path=addons i18n export shell", "odoo_i18n"],
        ["odoo-bin --dev=reload --db-filter=test_demo", "odoo_server"],
        ["odoo-bin server --test-file tests/test_demo.py", "odoo_test"],
        ["./odoo-bin db drop test_demo", "odoo_db"],
        ["odoo-bin populate --blueprint demo", "odoo_populate"],
        ["odoo-bin duplicate --models res.partner", "odoo_populate"],
        ["odoo-bin neutralize -d test_demo", "odoo_db"],
        ["odoo-bin cloc -p demo", "odoo_source"],
        ["odoo-bin scaffold -t theme demo", "odoo_source"],
        ["odoo-bin db load test_demo qa.zip --neutralize", "odoo_db"],
        ["odoo-bin populate --resume 7", "odoo_populate"],
        ["bash tools/setup_odoo_checks.sh refresh", "outside Pi"],
        ["bash tools/setup_odoo.sh", "outside Pi"],
        ["bash tools/setup_odoo.sh --check", "outside Pi"],
        ["python addons/mail/static/scripts/odoo-mailgate.py", "odoo_test"],
        ["./addons/web/tooling/hooks/pre-commit", "odoo_source"],
        ["odoo-bin server --http-port=8000", "odoo_server"],
        ["odoo-bin i18n export demo", "odoo_i18n"],
        ["python odoo/cli/upgrade_code.py", "odoo_source"],
        ["cd addons/web/tooling && ./reload.sh", "outside Pi"],
        ["bash addons/web/tooling/enable.sh", "outside Pi"],
        ["npm run lint-diff", "odoo_source"],
        ["npm run format-staged", "odoo_source"],
        ["odoo-bin module uninstall demo --dry-run", "odoo_module"],
        ["odoo-bin module force-demo", "odoo_module"],
        ["python3 odoo/tests/test_module_operations.py -d test_demo uninstall demo", "odoo_test"],
        ["python3 extensions/odoo_tools/check_addon.py", "odoo_source"],
        ["uv run ruff check example.py", "odoo_source"],
        ["python -m pylint example.py", "odoo_source"],
        ["ruff format example.py", "odoo_source"],
        ["cd /home/ubuntu/src/odoo && .venv/bin/ruff check tests/test_pages.py 2>&1 | head -20", "odoo_source"],
        ["cd ~/src/odoo && python -m pylint example.py", "odoo_source"],
        ["cd ~/src/odoo && bash -lc 'community/odoo-bin module list'", "odoo_module"],
        ["cd ~/src/odoo && community/odoo-bin shell", "odoo_shell"],
        ["cd ~/src/odoo && community/odoo-bin db list", "odoo_db"],
        ["printf 'odoo-bin shell' | eslint app.js", "odoo_source"],
        ["odoo-bin server && echo --test-tags", "odoo_server"],
        ["ruff check file.py && odoo-bin --help", "odoo_source"],
        ["dropdb test_demo", "odoo_db"],
    ]) {
        const result = h.bash(command);
        assert.equal(result?.block, true, command);
        assert.ok(result.reason.includes(expected), command);
        if (expected.startsWith("odoo_")) assert.equal(result.reason, "Use " + expected + " for this operation.");
    }
    for (const command of [
        "odoo-bin --help",
        "odoo-bin shell --help",
        "cd ~/src/odoo/community && python3 setup/package.py",
        "timeout 30s python $HOME/src/odoo/community/addons/web/tooling/icons/generate_icons.py",
        "odoo-bin help",
    ]) {
        assert.equal(h.bash(command)?.block, true, command);
        assert.doesNotMatch(h.bash(command).reason, /odoo_tools/);
    }
    for (const command of ["./community/addons/populate/scripts/plot_distributions.py", "odoo-bin db rename old new", "odoo-bin db duplicate old new", "odoo-bin deploy demo --db test_demo"]) {
        assert.match(h.bash(command).reason, /No matching addon operation/);
    }
});

test("source inspection and unrelated scripts have no discovery prerequisite", () => {
    const h = fixture();
    h.start();
    for (const command of [
        "git grep 'odoo-bin shell' -- addons",
        "rg 'test_.*' ~/src/odoo/log/suite.log",
        "cat addons/web/tooling/refresh.sh",
        "cd ~/src/odoo/community && git status --short",
        "cd ~/src/odoo && rg 'ruff|odoo-bin' tests",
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
    assert.match(h.steer([{ type: "text", text: injection }]).odoo_workflow, /absolute addon directories/);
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
    assert.match(h.start("", undefined, "auto-recover"), /absolute addon directories/);
    assert.equal(h.bash("odoo-bin shell").block, true);
});
