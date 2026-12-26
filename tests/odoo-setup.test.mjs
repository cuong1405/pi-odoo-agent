import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const pin = "530bc2789e2f5df794cc30f6daa50624db65e5c0";
const setup = fileURLToPath(new URL("../tools/setup_odoo.sh", import.meta.url));

// Keep OS package management, network and PostgreSQL out of the offline suite.
function fixture(t) {
    const home = mkdtempSync(join(tmpdir(), "odoo-setup-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const workspace = join(home, "src/odoo");
    const checkout = join(workspace, "community");
    const current = join(workspace, ".pi-odoo-checks/current");
    const calls = join(home, "calls");
    function file(path, body = "", executable = false) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, body, { mode: executable ? 0o755 : 0o644 });
    }
    function mock(path, script = "exit 0") {
        file(path, '#!/bin/bash\necho "${0##*/} $*" >> "$HOME/calls"\n' + script + "\n", true);
    }
    for (const name of ["apt-get", "bwrap", "ffmpeg", "node", "npm", "psql", "pg_dump", "snap", "tmux", "systemctl"]) {
        mock(join(home, "bin", name));
    }
    mock(join(home, "bin/git"), `
if [[ $* == *rev-parse* ]]; then echo "${pin}"; fi
if [[ $* == *checkout* ]]; then cp -R "$HOME/origin/." "$2/"; fi`);
    mock(join(home, "bin/pg_lsclusters"), 'echo "18 main 5432 online postgres /var/lib/postgresql/18/main /var/log/postgresql/postgresql-18-main.log"');
    mock(join(home, ".pi/agent/bin/pi"));
    mock(join(home, "bin/curl"), "exit 1");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    file(join(checkout, "skills/odoo-git/SKILL.md"), "Git");
    mock(join(home, "bin/dpkg-query"), 'if [[ ${!#} == libldap-dev ]]; then exit 1; fi\necho "install ok installed"');
    mock(join(home, "bin/sudo"));
    mock(join(home, "bin/uv"), 'if [[ $* == *--dry-run* && -f $HOME/outdated ]]; then echo "Would install 1 package"; fi');
    for (const name of ["odoo-bin", "requirements.txt", "addons/populate/requirements.txt", "ruff.toml"]) {
        file(join(checkout, name));
    }
    for (const name of ["package.json", "eslintignore", "eslintrc.json", "jsconfig.json"]) {
        file(join(checkout, "addons/web/tooling/_" + name));
        file(join(current, name.startsWith("eslint") ? "." + name : name));
    }
    for (const dir of [".git", "python/pylint", "python/pygments"]) mkdirSync(join(current, dir), { recursive: true });
    for (const bin of ["eslint", "prettier", "lint-staged"]) mock(join(current, "node_modules/.bin", bin));
    file(join(workspace, "config/odoo.conf"), "[options]\n");
    mock(join(workspace, ".venv/bin/ruff"));
    mock(join(workspace, ".venv/bin/python"), 'if [[ $* == *check_odoo_runtime.py* ]]; then [[ $ODOO_RC == "$HOME/src/odoo/config/odoo.conf" && -z ${ODOO_ADDONS_PATH+x} ]]; fi');
    function run(args, env = {}) {
        file(calls);
        const result = spawnSync("/bin/bash", [setup, ...args], {
            env: { HOME: home, PATH: home + "/bin:/usr/bin:/bin", ...env }, cwd: home, encoding: "utf8",
        });
        return { ...result, calls: readFileSync(calls, "utf8") };
    }
    return { home, workspace, checkout, run, mock };
}

test("check-only mode reports missing packages without invoking installers or creating logs", t => {
    const { home, workspace, run } = fixture(t);
    writeFileSync(join(home, "outdated"), "");
    const result = run(["--check"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Ubuntu packages libldap-dev/);
    assert.match(result.stderr, /Odoo Python requirements/);
    assert.match(result.calls, /uv pip install .*--dry-run/);
    assert.doesNotMatch(result.calls, /^sudo |^npm install|^uv venv/m);
    assert.equal(existsSync(join(workspace, "log")), false);
});

test("installation targets missing Ubuntu packages and both pinned Python requirements", t => {
    const { workspace, run } = fixture(t);
    const result = run([]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.calls, /^sudo apt-get install -y --no-install-recommends libldap-dev$/m);
    assert.doesNotMatch(result.calls, /^sudo .*postgresql|^npm install|^uv venv/m);
    assert.match(result.calls, /uv pip install --python .*\.venv\/bin\/python -r .*community\/requirements.txt -r .*populate\/requirements.txt ruff websocket-client watchdog/);
    assert.match(result.calls, /npm ls --offline/);
    assert.ok(existsSync(join(workspace, "log")));
});

test("an installed local PostgreSQL cluster and login are reused", t => {
    const { run } = fixture(t);
    const result = run([], { ODOO_RC: "/obsolete", ODOO_ADDONS_PATH: "/obsolete", PGHOST: "/var/run/postgresql" });
    assert.match(result.calls, /python -B .*check_odoo_runtime.py$/m);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.calls, /^sudo .*?(?:postgresql|createuser|pg_createcluster)/m);
});

test("invalid arguments and checkout destinations never start installation", t => {
    const { checkout, run } = fixture(t);
    assert.equal(run(["--typo"]).status, 2);
    for (const key of ["ODOO_CHECK_TOOLS", "ODOO_LOG_DIR"]) {
        const result = run([], { [key]: join(checkout, "tools") });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /inside Community/);
        assert.equal(result.calls, "");
    }
});

test("bootstrap pins Community, creates host services, installs Pi and preserves local changes on rerun", t => {
    const { home, workspace, checkout, run, mock } = fixture(t);
    const config = join(workspace, "config/odoo.conf");
    const rc = join(home, ".bashrc");
    writeFileSync(rc, "export KEEP=1\nalias pi-new='old --add-dir /home/ubuntu/leonixvn'\n");
    rmSync(config);
    renameSync(checkout, join(home, "origin"));
    renameSync(join(workspace, ".venv"), join(home, "venv"));
    renameSync(join(home, ".pi/agent/bin/pi"), join(home, "launcher"));
    mock(join(home, "bin/curl"), `echo 'cp "$HOME/launcher" "$HOME/.pi/agent/bin/pi"'`);
    mock(join(home, "bin/uv"), 'if [[ $1 == venv ]]; then cp -R "$HOME/venv" "$HOME/src/odoo/.venv"; fi');
    for (const name of ["systemctl", "psql"]) mock(join(home, "bin", name), "exit 1");
    mock(join(home, "bin/snap"), '[[ -f "$HOME/chromium" ]]');
    mock(join(home, "bin/sudo"), 'if [[ $* == "snap install chromium" ]]; then touch "$HOME/chromium"; fi');
    const result = run([]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.calls.includes("fetch --depth=1 origin " + pin));
    assert.ok(result.calls.includes("checkout -q --detach " + pin));
    assert.match(result.calls, /sudo systemctl start postgresql@18-main/);
    assert.match(result.calls, /sudo -u postgres createuser --cluster 18\/main --createdb ubuntu/);
    assert.match(result.calls, /sudo snap install chromium/);
    assert.match(result.calls, /uv python install --no-bin 3\.13/);
    assert.match(result.calls, /uv venv --managed-python --python 3\.13/);
    assert.doesNotMatch(result.calls, /pi install/);
    const conf = readFileSync(config, "utf8");
    assert.ok(conf.includes("addons_path = " + checkout + "/addons\n"));
    assert.ok(conf.includes("data_dir = " + home + "/.local/share/Odoo"));
    assert.match(conf, /db_host = \/var\/run\/postgresql/);
    const profile = readFileSync(rc, "utf8");
    assert.match(profile, /export KEEP=1/);
    assert.match(profile, /alias pi-new="tmux new -s pi 'bwrap-pi.sh'"/);
    assert.doesNotMatch(profile, /--add-dir/);
    assert.ok(profile.includes('alias pi-continue="tmux attach -t pi"'));
    assert.ok(profile.includes('export ODOO_BROWSER_BIN=/snap/chromium/current/usr/lib/chromium-browser/chrome'));
    assert.ok(existsSync(join(home, ".local/bin/bwrap-pi.sh")));
    writeFileSync(config, "[options]\nhttp_port = 8888\n");
    writeFileSync(join(checkout, "odoo-bin"), "keep");
    const again = run([]);
    assert.equal(again.status, 0, again.stderr);
    assert.doesNotMatch(again.calls, /fetch --depth|pi install|uv venv|sudo snap install/);
    assert.equal(readFileSync(rc, "utf8"), profile);
    assert.match(readFileSync(config, "utf8"), /8888/);
    assert.equal(readFileSync(join(checkout, "odoo-bin"), "utf8"), "keep");
});

test("a different Community revision is never overwritten", t => {
    const { home, run, mock } = fixture(t);
    mock(join(home, "bin/git"), "echo other");
    const result = run([]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected Community/);
    assert.doesNotMatch(result.calls, /checkout|reset|sudo/);
});

test("generated config includes installed addon roots and an installed host passes a read-only check", t => {
    const { home, workspace, checkout, run, mock } = fixture(t);
    const config = join(workspace, "config/odoo.conf");
    const enterprise = join(workspace, "enterprise");
    const tutorials = join(home, "leonixvn/leonix-tutorials/addons");
    mkdirSync(enterprise);
    mkdirSync(tutorials, { recursive: true });
    rmSync(config);
    mock(join(home, "bin/dpkg-query"), 'echo "install ok installed"');
    const install = run([]);
    assert.equal(install.status, 0, install.stderr);
    assert.ok(readFileSync(config, "utf8").includes("addons_path = " + [checkout + "/addons", enterprise, tutorials].join(",")));
    const check = run(["--check"]);
    assert.equal(check.status, 0, check.stderr);
    assert.doesNotMatch(check.calls, /^sudo |^pi install|^uv venv|^curl /m);
});

test("tmux launcher mounts the workspace and requested addon directory", t => {
    const { home, workspace, run, mock } = fixture(t);
    const install = run([]);
    assert.equal(install.status, 0, install.stderr);
    const args = join(home, "args");
    const addons = join(home, "leonixvn");
    mkdirSync(addons);
    mock(join(home, "bin/id"), "echo 1000");
    mock(join(home, "bin/bwrap"), '[[ ${*: -2:1} != ls ]] || exit 1\nprintf "%s\\n" "$@" > "$HOME/args"');
    const result = spawnSync(join(home, ".local/bin/bwrap-pi.sh"), ["--add-dir", addons, "--model", "test model"], {
        env: { HOME: home, PATH: home + "/.pi/agent/bin:" + home + "/bin:/usr/bin:/bin" }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const argv = readFileSync(args, "utf8").trim().split("\n");
    assert.ok(argv.join(" ").includes("--bind " + workspace + " " + workspace));
    assert.ok(argv.join(" ").includes("--bind " + addons + " " + addons));
    assert.ok(!argv.includes("--add-dir"));
    assert.deepEqual(argv.slice(-3), [join(home, ".pi/agent/bin/pi"), "--model", "test model"]);
});

test("Gemini workflow deploys without provisioning Odoo or changing credentials", t => {
    const home = mkdtempSync(join(tmpdir(),"gemini-setup-"));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const agent = join(home,".pi/agent");
    mkdirSync(join(home,"src/odoo/community"),{recursive:true});
    mkdirSync(join(agent,"extensions"),{recursive:true});
    writeFileSync(join(agent,"extensions/auto-recover.ts"),"legacy");
    writeFileSync(join(agent,"extensions/require-review-gate.ts"),"legacy");
    mkdirSync(join(agent,"skills/odoo-task-requirements"),{recursive:true});
    writeFileSync(join(agent,"gemini-web.key"),"fixture");
    writeFileSync(join(agent,"settings.json"),'{"custom":true}');
    const script = join(dirname(setup),"install_gemini_workflow.sh");
    for (let n=0;n<2;n++) {
        const run = spawnSync("bash",[script],{env:{...process.env,HOME:home},encoding:"utf8"});
        assert.equal(run.status,0,run.stderr);
    }
    const config=JSON.parse(readFileSync(join(agent,"settings.json")));
    assert.equal(config.custom,true);
    assert.equal(config.defaultProvider,"gemini-web");
    assert.equal(config.defaultModel,"gemini-auto");
    assert.deepEqual(config.enabledModels,["gemini-web/gemini-auto","gemini-web/gemini-helium"]);
    assert.equal(readFileSync(join(agent,"gemini-web.key"),"utf8"),"fixture");
    assert.equal(readFileSync(join(agent,"disabled/auto-recover.ts"),"utf8"),"legacy");
    assert.ok(existsSync(join(agent,"extensions/odoo-flow.ts")));
    assert.ok(!existsSync(join(agent,"extensions/require-review-gate.ts")));
    assert.ok(!existsSync(join(agent,"skills/odoo-task-requirements")));
    assert.equal(config.compaction,undefined);
});
