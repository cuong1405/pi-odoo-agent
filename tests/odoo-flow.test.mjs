import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { toolsSource, validateToolArguments } from "./task-scope.mjs";
import { flowSource } from "./task-scope.mjs";

async function harness(t, {configureTask}={}) {
    const root = mkdtempSync(path.join(tmpdir(),"pi-native-"));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const repo = path.join(root,"repo");
    const config = path.join(root,"config","odoo.conf");
    mkdirSync(path.dirname(config));
    writeFileSync(config,"[options]");
    mkdirSync(repo);
    mkdirSync(path.join(root,"community"));
    mkdirSync(path.join(root,"log"));
    const git = (...args) => execFileSync("git",["-C",repo,...args],{encoding:"utf8"}).trim();
    git("init","-q");
    git("-c","user.name=Test","-c","user.email=test@example.com","commit","--allow-empty","-qm","Base");
    const task={addons:[repo],base:{commit:git("rev-parse","HEAD")}};
    configureTask?.(task);
    const skills = path.join(root,"skills");
    mkdirSync(path.join(skills,"odoo-review"),{recursive:true});
    writeFileSync(path.join(skills,"odoo-review","SKILL.md"),"Actual review instructions");
    const entries=[],hooks={},tools={};
    const h={root,repo,config,task,tools,entries,messages:[],compacts:[],errors:[]};
    const ctx={cwd:repo,sessionManager:{getBranch:()=>entries,getSessionId:()=>"fixture"},
        ui:{notify:e=>h.errors.push(e)},isIdle:()=>true,hasPendingMessages:()=>false,
        compact:opts=>h.compacts.push(opts)};
    const pi={
        registerTool(tool){tools[tool.name]=async args=>tool.execute("test",validateToolArguments(tool,{name:tool.name,arguments:args}),undefined,undefined,ctx)},
        on(name,fn){hooks[name]=fn},
        exec:(...args)=>h.exec(...args),
        appendEntry:(customType,data)=>entries.push({type:"custom",customType,data}),
        sendMessage:(msg,options)=>{assert.ok(options.triggerTurn); h.messages.push(msg)},
    };
    for(const source of [toolsSource,flowSource]){
        const code=source.replaceAll("process.env.ODOO_SKILLS_DIR",JSON.stringify(path.join(root,"community/skills")))
            .replaceAll("process.env.PI_SKILLS_DIR",JSON.stringify(skills));
        (await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"))).default(pi);
    }
    h.settle=(message,aborted=false)=>{
        entries.push({type:"message",message});
        hooks.agent_settled({aborted},ctx);
    };
    h.verify=tools.odoo_verify;
    await tools.odoo_compact({addons:task.addons});
    return h;
}

test("native compact → implement → review → fix → review → stop",async t=>{
    const h=await harness(t);
    const start={role:"toolResult",toolName:"odoo_compact",isError:false};
    const done={role:"assistant",stopReason:"stop"};
    h.settle(start);
    h.compacts.shift().onError(new Error("Nothing to compact (session too small)"));
    assert.match(h.messages.shift().content,/Implement/);
    h.settle(done);
    h.compacts.shift().onComplete();
    assert.match(h.messages.shift().content,/Actual review instructions/);
    const call=await h.tools.odoo_compact({addons:h.task.addons});
    assert.equal(call.terminate,true);
    h.settle(start);
    h.compacts.shift().onComplete();
    assert.match(h.messages.shift().content,/Implement/);
    h.settle(done);
    h.compacts.shift().onComplete();
    assert.match(h.messages.shift().content,/Actual review instructions/);
    h.settle(done);
    assert.equal(h.entries.at(-1).data,null);
    h.settle(done);
    assert.equal(h.compacts.length,0);
    assert.equal(h.messages.length,0);
});
test("abort, provider errors and failed compactions never launch review",async t=>{
    const h=await harness(t);
    h.settle({role:"assistant",stopReason:"stop"},true);
    h.settle({role:"assistant",stopReason:"error"});
    assert.equal(h.compacts.length,0);
    h.settle({role:"assistant",stopReason:"stop"});
    h.compacts.shift().onError(new Error("503"));
    assert.deepEqual(h.errors,["503"]);
    assert.equal(h.messages.length,0);
});
async function addonFixture(t) {
    const h = await harness(t);
    writeFileSync(path.join(h.repo, "__manifest__.py"), "{}\n");
    h.commit = () => {
        execFileSync("git", ["-C", h.repo, "add", "."]);
        execFileSync("git", ["-C", h.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "[IMP] repo: verify loan"]);
    };
    h.commit();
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
    await h.tools.odoo_test({ addons: [addon], mode: "run", selector: ":TestLoan" });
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
        { mode: "run", selector: "TestLoan" },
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
});

test("focused tests and final verification preserve every extracted failure", async t => {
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
    await assert.rejects(h.tools.odoo_test({ addons: [h.repo], mode: "run", selector: ":TestDelivery" }),
        error => error.message === message);
});

test("focused replay errors are returned directly to the reviewer", async t => {
    const h = await addonFixture(t);
    await h.verify(h.params);
    h.exec = () => ({ code: 1, stderr: "TestLoan.test_read failed" });
    await assert.rejects(h.tools.odoo_test({ addons: [h.repo], mode: "run", selector: ":TestLoan" }), /test_read failed/);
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

