import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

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
    for (const name of ["apt-get", "bwrap", "git", "pi", "ffmpeg", "node", "npm", "psql", "pg_dump", "chromium"]) {
        mock(join(home, "bin", name));
    }
    mock(join(home, "bin/grep"), 'if [[ $* == *ID=ubuntu* ]]; then exit 0; fi\nexec /usr/bin/grep "$@"');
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
    return { home, workspace, checkout, run };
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

test("a local connection does not trigger PostgreSQL server provisioning", t => {
    const { run } = fixture(t);
    const result = run([], { ODOO_RC: "/obsolete", ODOO_ADDONS_PATH: "/obsolete", PGHOST: "/var/run/postgresql" });
    assert.match(result.calls, /python -B .*check_odoo_runtime.py$/m);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.calls, /^sudo apt-get install .*\bpostgresql(?:-contrib)?\b/m);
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

test("setup requires the existing workspace config", t => {
    const { workspace, run } = fixture(t);
    const config = join(workspace, "config/odoo.conf");
    rmSync(config);
    const result = run([]);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("readable Odoo configuration at " + config));
    assert.equal(result.calls, "");
    assert.ok(!existsSync(config));
});
