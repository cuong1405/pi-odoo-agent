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
import { agent } from "./task-scope.mjs";

const skills = path.resolve("skills");
const source = stripTypeScriptTypes(readFileSync("extensions/odoo_tools/guidelines.ts", "utf8")).replace(
  "process.env.PI_SKILLS_DIR", JSON.stringify(skills),
);
const { planningGuidelines, assignmentGuidelines } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

test("both complete planning tables map to independently assignable sections", () => {
  const prompt = planningGuidelines();
  let count = 0;
  for (const name of ["odoo-guidelines", "odoo-web-guidelines"]) {
    const rows = readFileSync(join(skills, name, "SKILL.md"), "utf8").split("\n").filter(row => row.startsWith("|"));
    assert.ok(prompt.includes(rows.join("\n")));
    for (const row of rows.slice(2)) {
      const link = name + "/" + row.match(/\]\((guidelines\/[^)]+)\)/)[1];
      const text = assignmentGuidelines({ scope: [{ guidelines: [link] }] });
      assert.ok(text.includes(link + "\n# "));
      assert.doesNotMatch(text, /\| Guideline \| Read it when/);
      count++;
    }
  }
  assert.equal(count, 43);
});

test("Pi loads the real extension", async () => {
  const { loadExtensions } = await import(new URL("./core/extensions/loader.js", agent));
  const { errors, extensions } = await loadExtensions(
    [path.resolve("extensions/require-review-gate.ts")],
    process.cwd(),
  );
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

test("install managed skills as copies without writing through old Community links", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "pi-odoo-guides-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const checkout = join(repo, "community");
  const dst = join(repo, ".pi/agent/skills");
  const src = join(checkout, "skills/odoo-guidelines");
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  writeFileSync(join(src, "SKILL.md"), "upstream");
  symlinkSync(src, join(dst, "odoo-guidelines"));
  const install = () =>
    spawnSync("bash", ["tools/install_skills.sh", checkout], {
      env: { ...process.env, HOME: repo },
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

test("only explicit references are required and injected once across areas", () => {
  const link = key => key === "javascript-formatting"
    ? "odoo-web-guidelines/guidelines/javascript.md#" + key
    : "odoo-guidelines/guidelines/xml.md#" + key;
  const scope = [
    {
      area: "views/form.xml",
      guidelines: [link("views-actions-and-data-records")],
    },
    { area: "static/src/list.js", guidelines: [link("javascript-formatting"), link("views-actions-and-data-records")] },
  ];
  const row = { id: "ROW", description: "Do not insert this prose", checks: [], scope };
  const text = assignmentGuidelines(row);
  assert.doesNotMatch(text, /Do not insert this prose|<xpath expr='\/\/field'\/>/);
  assert.doesNotMatch(text, /## Record conventions|#put-code-in-the-module|^# Anchor view inheritance|#organize-files/m);
  assert.equal(text.match(/#views-actions-and-data-records/g).length, 1);
  assert.match(text, /# JavaScript formatting/);
  scope[1].guidelines.push("../../untrusted#javascript-formatting");
  assert.throws(() => assignmentGuidelines({ scope: [{ guidelines: [link("missing")] }] }), /Unknown guideline/);
  assert.throws(() => assignmentGuidelines(row), /Unknown guideline/);
});
