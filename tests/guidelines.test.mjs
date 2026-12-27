import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { agent, injection, withTaskScope } from "./task-scope.mjs";

const skills = path.resolve("skills");
const source = withTaskScope(stripTypeScriptTypes(readFileSync("extensions/odoo-guidelines.ts", "utf8"))).replace(
  "process.env.PI_SKILLS_DIR",
  JSON.stringify(skills),
);
const {
  default: guard,
  triggers,
  loadIndex,
} = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const table = loadIndex();

// Each row has an independent positive example. Compare their union with the
// Markdown links so a new condition cannot silently ship without a detector.
const cases = [
  ["module-structure-and-file-naming", "models/new.py", "", true],
  ["manifest", "__manifest__.py"],
  ["imports", "demo.py", "import os"],
  ["naming-and-model-layout", "models/loan.py", "class Loan(models.Model):"],
  ["translate-only-static-literals", "wizard.py", "raise UserError(_('Denied'))"],
  ["recordsets-domains-and-context", "loan.py", "books.with_context(active_test=False)"],
  ["computes-onchange-and-constraints", "loan.py", "@api.depends('amount')"],
  ["end-_order-on-a-unique-field", "loan.py", "_order = 'amount, id'"],
  ["methods-and-extension-points", "loan.py", "def _prepare_values(self):"],
  ["set-a-state-never-flip-it", "views/book.xml", '<button name="action_publish"/>'],
  ["transactions-and-exceptions", "loan.py", "with self.env.cr.savepoint():"],
  ["fields", "loan.py", "name = fields.Char()"],
  ["controllers", "controllers/portal.py"],
  ["views-actions-and-data-records", "data/example.xml"],
  ["anchor-view-inheritance-on-names-never-on-position", "views/book.xml", '<field name="inherit_id"/>'],
  ["qweb-pdf-reports", "report/book.xml"],
  ["access-rights", "security/ir.model.access.csv"],
  ["batch-orm-calls", "loan.py", "for rec in self:\n  rec.search_count([])"],
  ["use-search_fetch-when-the-domain-and-the-rules-are-simple", "loan.py", "books.search([]).mapped('name')"],
  ["do-not-read-an-x2many-that-grows-without-bound", "loan.py", "book.message_ids"],
  ["performance-conventions", "loan.py", "records.filtered('active')"],
  ["tests", "tests/test_book.py"],
  ["freeze-the-cursor-time-with-mock_datetime_and_now", "tests/test_book.py", "book.write_date"],
  ["check-a-json-rpc-call-by-its-result-never-by-its-status", "tests/test_book.py", "self.url_open('/')"],
  ["run-the-postcommit-hooks-a-test-depends-on", "tests/test_book.py", "cr.postcommit.run()"],
  ["clear-the-cache-before-acting-as-a-restricted-user", "tests/test_book.py", "book.with_user(portal)"],
  ["plain-ascii-punctuation-in-comments-and-messages", "loan.py", "# Compute tax"],
  ["comment-a-deviation-the-requirements-force", "loan.py", "# workaround for caller"],
  ["organize-files-by-feature-not-by-type", "static/src/loan.xml", "", true],
  ["end-a-sort-comparator-on-a-unique-key", "static/src/book.js", "rows.toSorted(compare)"],
  ["batch-rpcs", "static/src/book.js", "for (const row of rows) await this.orm.read(row)"],
  ["give-every-icon-roleimg-and-a-label-or-aria-hidden", "static/src/book.xml", '<i class="fa fa-check"/>'],
  ["avoid-getters", "static/src/book.js", "get total() {"],
  ["avoid-patching-javascript-code", "static/src/book.js", "patch(Book.prototype, {})"],
  ["use-window-members-directly-not-the-browser-object", "static/src/book.js", "browser.setTimeout(fn)"],
  ["use-the-owl-3-hooks-not-the-owl-2-compatibility-ones", "static/src/book.js", "useEffect(fn)"],
  ["order-concurrent-calls-with-the-concurrency-helpers", "static/src/book.js", "load().then(fn)"],
  ["javascript-formatting", "static/src/book.js"],
  ["pair-every-absence-check-with-a-positive-one", "static/tests/book.test.js", "expect('.x').not.toBeVisible()"],
  ["freeze-the-time-when-a-test-meets-a-timer", "static/tests/book.test.js", "await advanceTime(20)"],
  ["scss-and-css", "static/src/book.scss"],
  ["assets", "static/lib/foo/a.js"],
];

for (const [key, file, code = "", creating = false] of cases) {
  test("Read it when: " + key, () => {
    assert.ok(triggers(file, code, creating).has(key));
    const rule = table.get(key);
    assert.ok(rule?.when && rule.end >= rule.start);
    assert.ok(readFileSync(path.join(skills, rule.file), "utf8").split("\n")[rule.start - 1].startsWith("# "));
  });
}

test("all 43 pinned links map to their own heading and trigger", () => {
  const anchors = [...table.keys()].filter(
    (k) => !["odoo-guidelines", "odoo-web-guidelines", "record-conventions"].includes(k),
  );
  assert.equal(anchors.length, 43);
  assert.deepEqual(
    new Set([...cases.map((c) => c[0]), "put-code-in-the-module-that-owns-its-concern"]),
    new Set(anchors),
  );
  assert.deepEqual([...triggers("static/description/example.js", "patch(foo)")], []);
  assert.deepEqual([...triggers("static/lib/vendor.js", "patch(foo)")], ["assets"]);
  assert.deepEqual([...triggers("static/src/foo.js", "const n = 1")], ["javascript-formatting"]);
  assert.deepEqual([...triggers("foo.py", "import os")], ["imports", "naming-and-model-layout"]);
  assert.ok(!triggers("static/src/foo.js", "rpc('/x')").has("batch-rpcs"));
});

function fixture(t) {
  const repo = mkdtempSync(path.join(tmpdir(), "pi-odoo-guides-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const addon = path.join(repo, "custom");
  mkdirSync(addon);
  writeFileSync(path.join(addon, "__manifest__.py"), "{'version':'19.0.1.0.0'}");
  const branch = [];
  const ctx = { cwd: repo, sessionManager: { getBranch: () => branch, getEntries: () => branch } };
  const hooks = {};
  const f = {
    repo,
    addon,
    branch,
    call: (toolName, input = {}) => hooks.tool_call({ toolName, input }, ctx),
    start: (reason) => hooks.session_start({ reason }, ctx),
    prompt: (systemPromptOptions) => hooks.before_agent_start({ systemPromptOptions }, ctx),
    read(file, offset = 1, limit = Infinity, error = false, override) {
      const id = String(branch.length);
      const full = path.resolve(skills, file);
      const text =
        override ??
        readFileSync(full, "utf8")
          .split("\n")
          .slice(offset - 1, offset - 1 + limit)
          .join("\n");
      branch.push(
        {
          id: "call-" + id,
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", name: "read", id, arguments: { path: full, offset } }],
          },
        },
        {
          id: "result-" + id,
          type: "message",
          message: {
            role: "toolResult",
            toolName: "read",
            toolCallId: id,
            isError: error,
            content: [{ type: "text", text }],
          },
        },
      );
    },
    follow(reason) {
      const calls = [...reason.matchAll(/^read (.+) offset=(\d+) limit=(\d+)$/gm)];
      assert.ok(calls.length > 0, reason);
      for (const [, file, offset, limit] of calls) f.read(file, Number(offset), Number(limit));
    },
  };
  guard({
    appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
    on(name, fn) {
      hooks[name] = fn;
    },
    events: {
      emit(name, r) {
        if (f.scope) r.resolve = () => f.scope;
      },
    },
  });
  return f;
}
test("custom addon changes require exact current-branch lines, never stable policy", (t) => {
  const f = fixture(t);
  const write = () => f.call("write", { path: "custom/models/book.py", content: "import os" });
  const first = write();
  assert.ok(first.block);
  assert.match(first.reason, /Put code in the module/);
  assert.doesNotMatch(first.reason, /stable-policy|Translate only/);
  f.follow(first.reason);
  assert.match(write().reason, /Revise/);
  assert.equal(f.call("write", { path: "custom/models/book.py", content: "import sys" }), undefined);
  const edit = () =>
    f.call("edit", {
      path: "custom/models/book.py",
      edits: [{ oldText: "", newText: "raise UserError(_('Denied'))" }],
    });
  const next = edit();
  assert.match(next.reason, /Translate only/);
  assert.doesNotMatch(next.reason, /stable-policy/);
  const python = "odoo-guidelines/guidelines/python.md";
  f.read(python, 1, Infinity, true);
  f.read(python, 1, Infinity, false, "made up");
  assert.match(edit().reason, /Translate only/);
  f.follow(next.reason);
  assert.match(edit().reason, /Revise/);
  f.branch.push({ type: "compaction" });
  assert.ok(write().block);
  f.follow(write().reason);
  f.branch.push({ type: "message", message: { role: "user", content: injection } });
  assert.ok(write().block);
});
test("opening existing history requires fresh reads on startup and resume", (t) => {
  const f = fixture(t);
  const run = () => f.call("odoo_source", { action: "js-format-diff" });
  f.follow(run().reason);
  for (const reason of ["startup", "resume"]) {
    assert.equal(run(), undefined);
    f.start(reason);
    assert.ok(run().block);
    f.follow(run().reason);
    assert.equal(run(), undefined);
  }
});

test("Pi limits the Git skill requirement to drafting commit messages", (t) => {
  const f = fixture(t);
  const options = {
    contextFiles: [{ path: "/workspace/AGENTS.md", content: "Workspace rules\n- Branch, commit, PR → odoo-git" }],
    skills: [{ name: "odoo-git", description: "Branch, commit, PR" }],
  };
  f.prompt(options);
  const prompt = options.contextFiles[0].content;
  assert.ok(prompt.includes(options.skills[0].description));
  assert.ok(prompt.startsWith("Workspace rules"));
  assert.doesNotMatch(prompt, /Branch, commit, PR/);
  assert.match(prompt, /odoo-git only before drafting or revising a commit message/);
  assert.equal(f.call("bash", { command: "git status" }), undefined);
});

test("multiple partial reads count only at their actual offset", (t) => {
  const f = fixture(t);
  const run = () => f.call("odoo_source", { action: "js-format-diff" });
  const row = table.get("javascript-formatting");
  f.read("odoo-web-guidelines/SKILL.md");
  f.read(row.file, row.start, 2);
  assert.ok(run().block);
  f.read(row.file, row.start + 2);
  assert.equal(run(), undefined);
  assert.equal(f.call("write", { path: "other.py", content: "import os" }), undefined);
  assert.equal(f.call("bash", { command: "git status" }), undefined);
});
test("commit and managed verification catch edits made outside Pi", (t) => {
  const f = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: f.repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
  f.scope = { roots: new Set([f.repo]), addons: [f.addon], base: git("rev-parse", "HEAD"), canVerify: true };
  writeFileSync(path.join(f.addon, "loan.py"), "class Book:\n    _order = 'id'\n");
  const verify = () => f.call("odoo_verify", { addons: [f.addon] });
  assert.match(verify().reason, /unique field/);
  f.follow(verify().reason);
  assert.equal(verify(), undefined);
  git("add", ".");
  f.scope = undefined;
  const commit = () => f.call("bash", { command: "git commit -m update" });
  assert.match(commit().reason, /Plain ASCII/);
  f.follow(commit().reason);
  assert.equal(commit(), undefined);
});
test("Pi loads the real extension", async () => {
  const { loadExtensions } = await import(new URL("./core/extensions/loader.js", agent));
  const { errors, extensions } = await loadExtensions([path.resolve("extensions/odoo-guidelines.ts")], process.cwd());
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
});
test("vendored Community skills match 530bc278", () => {
  const root = process.cwd();
  const files = ["skills/README.md"];
  for (const name of ["git", "guidelines", "review", "security", "stable-policy", "web-guidelines"]) {
    const dir = "skills/odoo-" + name;
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      assert.ok(!entry.isSymbolicLink());
      if (entry.isFile()) files.push(join(entry.parentPath, entry.name).slice(root.length + 1));
    }
  }
  // SHA-256 of sorted relative paths and original Git blob contents, NUL-delimited.
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(root, file)))
      .update("\0");
  }
  assert.equal(hash.digest("hex"), "3543a01a7e38e71cf3f07bee26fd862b3c92702dad23ddbb675a5319325f02ff");
});

test("XML record conventions follow the general rule even without XPath", (t) => {
  const f = fixture(t);
  const run = () => f.call("write", { path: "custom/views/book.xml", content: "<odoo/>" });
  const first = run().reason;
  assert.match(first, /Record conventions/);
  assert.doesNotMatch(first, /Anchor view/);
  f.follow(first);
  assert.match(run().reason, /Revise/);
  const extend = f.call("edit", {
    path: "custom/views/book.xml",
    edits: [{ oldText: "", newText: "<xpath expr='//field'/>" }],
  });
  assert.match(extend.reason, /Anchor view/);
});

test("read checks include partial edits inside loops and respect web exclusions", (t) => {
  const f = fixture(t);
  const dir = join(f.addon, "static/src");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "widget.js");
  writeFileSync(file, "for (const x of list) {\n  console.log(x);\n}");
  const result = f.call("edit", { path: file, edits: [{ oldText: "console.log(x);", newText: "await rpc(x);" }] });
  assert.match(result.reason, /Batch RPCs/);
  assert.match(result.reason, /Order concurrent/);
  assert.doesNotMatch(result.reason, /Organize files/);
  const vendor = f.call("write", { path: "custom/static/lib/v.js", content: "patch(x)" });
  assert.match(vendor.reason, /Assets/);
  assert.doesNotMatch(vendor.reason, /patching JavaScript|JavaScript formatting/);
});

test("requirements demand cited sections, missing anchors fail closed", (t) => {
  const f = fixture(t);
  const contract = (link) =>
    f.call("write", {
      path: join(process.env.ODOO_LOG_DIR ?? homedir() + "/src/odoo/log", "loan_requirements.json"),
      content: JSON.stringify({ scope: [{ guidelines: [link] }] }),
    });
  const link = "odoo-web-guidelines/guidelines/javascript.md#batch-rpcs";
  assert.match(contract(link + "-typo").reason, /Unknown guideline/);
  f.follow(contract(link).reason);
  assert.equal(contract(link), undefined);
});

test("moves, scaffold, shell bypass and read-only operations", (t) => {
  const f = fixture(t);
  const bash = (command) => f.call("bash", { command });
  assert.match(bash("git mv custom/foo.py custom/old.py").reason, /Module structure/);
  assert.match(bash("cd custom && mv old.js static/src/app.js").reason, /Organize files/);
  assert.match(f.call("odoo_source", { action: "scaffold" }).reason, /Manifest/);
  assert.equal(f.call("odoo_source", { action: "scaffold", args: ["--help"] }), undefined);
  f.scope = { addons: [f.addon], roots: new Set([f.repo]), canVerify: false };
  assert.match(bash("sed -i s/a/b/ custom/models/x.py").reason, /edit or write/);
  assert.equal(bash("rg -n 'write' custom"), undefined);
  assert.equal(f.call("read", { path: "custom/loan.py" }), undefined);
  assert.match(f.call("write", { path: join(skills, "odoo-review/SKILL.md"), content: "no" }).reason, /read-only/);
});

test("install managed skills as copies without writing through old Community links", (t) => {
  const f = fixture(t);
  const checkout = join(f.repo, "community");
  const dst = join(f.repo, ".pi/agent/skills");
  const src = join(checkout, "skills/odoo-guidelines");
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  writeFileSync(join(src, "SKILL.md"), "upstream");
  symlinkSync(src, join(dst, "odoo-guidelines"));
  const install = () =>
    spawnSync("bash", ["tools/install_skills.sh", checkout], {
      env: { ...process.env, HOME: f.repo },
      encoding: "utf8",
    });
  for (let i = 0; i < 2; i++) {
    const result = install();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(lstatSync(join(dst, "odoo-guidelines")).isDirectory());
    assert.equal(readFileSync(join(src, "SKILL.md"), "utf8"), "upstream");
    assert.equal(
      readFileSync(join(dst, "odoo-guidelines/guidelines/orm.md"), "utf8"),
      readFileSync("skills/odoo-guidelines/guidelines/orm.md", "utf8"),
    );
  }
  symlinkSync(src, join(dst, "odoo-guidelines/unsafe"));
  assert.notEqual(install().status, 0);
});

test("blocked drafts survive resume, changed tools and different edit boundaries", (t) => {
  const f = fixture(t);
  const path = join(f.addon, "book.py");
  writeFileSync(path, "import os\nvalue = 1\n");
  const edit = (oldText, newText) => f.call("edit", { path, edits: [{ oldText, newText }] });
  const write = (content) => f.call("write", { path, content });
  const first = edit("1", "2");
  f.follow(first.reason);
  const comment = write("import os\nvalue=2 # retry");
  assert.match(comment.reason, /Plain ASCII/);
  f.follow(comment.reason);
  assert.match(write("import os\nvalue=2 # retry").reason, /Revise/);
  f.branch.push({ type: "compaction" });
  f.start("resume");
  f.follow(first.reason);
  f.follow(comment.reason);
  assert.match(edit("value = 1", "value = 2").reason, /Revise/);
  assert.equal(write("import os\nvalue = 3"), undefined);
  f.branch.push({ type: "message", message: { role: "user", content: injection } });
  f.follow(first.reason);
  assert.equal(edit("1", "2"), undefined);
});

test("a new draft cannot drop unread rules from a blocked proposal", (t) => {
  const f = fixture(t);
  const write = (content) => f.call("write", { path: "custom/book.py", content });
  const first = write("raise UserError(_('Denied'))");
  assert.match(first.reason, /Translate only/);
  const second = write("import os");
  assert.match(second.reason, /Translate only/);
  f.follow(second.reason);
  assert.match(write("import os").reason, /Revise/);
  assert.match(write("raise UserError(_('Denied'))").reason, /Revise/);
  assert.equal(write("import sys"), undefined);
});

test("revised multi-edit drafts are checked against the original file and scoped by branch and file", (t) => {
  const f = fixture(t);
  const path = join(f.addon, "loan.py");
  writeFileSync(path, "start = 12\nend = 34\n");
  const edits = [
    { oldText: "12", newText: "5" },
    { oldText: "34", newText: "100" },
  ];
  const first = f.call("edit", { path, edits });
  f.follow(first.reason);
  const content = "start = 5\nend = 100\n";
  assert.match(f.call("write", { path, content }).reason, /Imports/);
  assert.match(f.call("edit", { path, edits: edits.toReversed() }).reason, /Revise/);
  assert.equal(f.call("edit", { path, edits: [edits[0], { oldText: "34", newText: "90" }] }), undefined);
  const other = join(f.addon, "other.py");
  writeFileSync(other, "");
  assert.equal(f.call("write", { path: other, content }), undefined);
  f.branch.splice(0, 1);
  assert.equal(f.call("write", { path, content }), undefined);
});
