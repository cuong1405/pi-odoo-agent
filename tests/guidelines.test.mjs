import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { agent, withTaskScope } from "./task-scope.mjs";

const skills = path.resolve("skills");
const source = withTaskScope(stripTypeScriptTypes(readFileSync("extensions/odoo-guidelines.ts", "utf8"))).replace(
  "process.env.PI_SKILLS_DIR",
  JSON.stringify(skills),
);
const {
  default: guard,
  triggers,
  loadIndex,
  validateGuidelines,
  assignmentGuidelines,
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
  const hooks = {};
  guard({
    on: (name, fn) => {
      hooks[name] = fn;
    },
  });
  return { repo, addon, hooks, prompt: (systemPromptOptions) => hooks.before_agent_start({ systemPromptOptions }) };
}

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
  assert.equal(f.hooks.tool_call, undefined, "No guideline blocks during implementation");
});

test("Pi loads the real extension", async () => {
  const { loadExtensions } = await import(new URL("./core/extensions/loader.js", agent));
  const { errors, extensions } = await loadExtensions(
    [path.resolve("extensions/odoo-guidelines.ts"), path.resolve("extensions/require-review-gate.ts")],
    process.cwd(),
  );
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 2);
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

test("scope matching checks existing source, new web files and exact indexed references", (t) => {
  const { addon } = fixture(t);
  mkdirSync(join(addon, "views"));
  writeFileSync(join(addon, "views/form.xml"), "<xpath expr='//field'/>");
  const link = (key) => table.get(key).file + "#" + key;
  const scope = [
    {
      area: "views/form.xml",
      guidelines: [link("put-code-in-the-module-that-owns-its-concern"), link("views-actions-and-data-records")],
    },
    { area: "static/src/list.js", guidelines: [link("javascript-formatting")] },
  ];
  const row = { id: "ROW", description: "Do not insert this prose", checks: [], scope };
  const validate = () => validateGuidelines({ addons: [addon], requirements: [row] });
  assert.throws(validate, /anchor-view-inheritance[\s\S]*organize-files-by-feature/);
  scope[0].guidelines.push(link("anchor-view-inheritance-on-names-never-on-position"));
  scope[1].guidelines.push(link("organize-files-by-feature-not-by-type"));
  validate();
  const text = assignmentGuidelines(row);
  assert.doesNotMatch(text, /Do not insert this prose|<xpath expr='\/\/field'\/>/);
  assert.equal(text.match(/## Record conventions/g).length, 1);
  assert.match(text, /# JavaScript formatting/);
  scope[1].guidelines.push("../../untrusted#javascript-formatting");
  assert.throws(validate, /unknown guideline/);
  assert.throws(() => assignmentGuidelines(row), /Unknown guideline/);
});
