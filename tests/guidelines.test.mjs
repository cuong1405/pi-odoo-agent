import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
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
