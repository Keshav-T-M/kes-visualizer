const assert = require("assert");
const path = require("path");
const { mergeFolderSchemas } = require("../src/core/folderMerge");

console.log("Running KES Multi-File Folder Merge Tests...\n");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${err.message}`);
    failed++;
  }
}

test("45. Merges numbered SQL migration files in order across schemas, FKs, indexes & RLS", () => {
  const migDir = path.join(__dirname, "..", "samples", "migrations");
  const res = mergeFolderSchemas(migDir);

  assert.strictEqual(res.error, undefined, res.error);
  assert.deepStrictEqual(res.files, ["001_users.sql", "002_orders.sql", "003_security.sql"]);
  assert.strictEqual(res.dialect, "postgres");
  assert.strictEqual(res.schema.tables.length, 2);
  assert.strictEqual(res.schema.relations.length, 1);
  assert.strictEqual(res.schema.readOnly, true);

  const orders = res.schema.tables.find((t) => t.name === "orders");
  assert.strictEqual(orders.rlsEnabled, true);
  assert.strictEqual(orders.policyCount, 1);
  assert.ok(res.schema.diagnostics.some((d) => d.summary.includes("Merged 3 schema file(s)")));
});

test("46. Gracefully returns error when folder does not exist", () => {
  const res = mergeFolderSchemas(path.join(__dirname, "nonexistent_dir_xyz"));
  assert.ok(res.error && res.error.includes("Folder not found"));
});

console.log(`\nFolder Merge Results: ${passed} passed, ${failed} failed.\n`);
process.exit(failed > 0 ? 1 : 0);