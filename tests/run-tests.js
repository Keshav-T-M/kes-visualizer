const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { parseKesContent } = require("../src/core/parser");
const { serializeLayout, computeLayoutDiff, recoverLayout } = require("../src/core/layout");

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

console.log("\nRunning KES Pillar 1 Compatibility & Layout Suite...\n");

test("1. Real pg_dump file parses with PKs, FKs, RLS & categorized diagnostics", () => {
  const dumpPath = path.join(__dirname, "..", "samples", "pg_dump_sample.sql");
  const raw = fs.readFileSync(dumpPath, "utf8");
  const res = parseKesContent(raw, "pg_dump_sample.sql", {
    allowAutoDetect: true,
    sourceMode: "existing"
  });

  assert.strictEqual(res.error, undefined, res.error);
  assert.strictEqual(res.dialect, "postgres");
  assert.strictEqual(res.tables.length, 2);
  assert.strictEqual(res.relations.length, 1);

  const acc = res.tables.find((t) => t.name === "accounts");
  assert.strictEqual(acc.columns.find((c) => c.name === "id").pk, true);
  assert.strictEqual(acc.columns.find((c) => c.name === "email").unique, true);

  const categories = new Set(res.diagnostics.map((d) => d.category));
  assert.ok(categories.has("non_structural_dump"), "Expected non_structural_dump diagnostics");
  assert.ok(categories.has("unsupported_object"), "Expected unsupported_object (CREATE EXTENSION)");
});

test("2. Real mysqldump with conditional comments & LOCK TABLES parses cleanly", () => {
  const dump = `
    /*!40101 SET NAMES utf8 */;
    DROP TABLE IF EXISTS \`customers\`;
    CREATE TABLE \`customers\` (
      \`id\` int NOT NULL AUTO_INCREMENT,
      \`email\` varchar(255) NOT NULL,
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB;
    LOCK TABLES \`customers\` WRITE;
    UNLOCK TABLES;
  `;
  const res = parseKesContent(dump, "dump.sql", { allowAutoDetect: true, sourceMode: "existing" });
  assert.strictEqual(res.error, undefined, res.error);
  assert.strictEqual(res.dialect, "mysql");
  assert.strictEqual(res.tables.length, 1);
  assert.ok(res.diagnostics.some((d) => d.category === "non_structural_dump"));
});

test("3. Strict cross-dialect rejection blocks SQLite AUTOINCREMENT inside Postgres .kes", () => {
  const bad = `-- @kes-dialect: postgres\nCREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT);`;
  const res = parseKesContent(bad, "invalid_sqlite.kes");
  assert.ok(res.error && res.error.includes("AUTOINCREMENT"));
});

test("4. Auto-detects SQLite, Prisma, Drizzle, and SQLAlchemy in Mode B", () => {
  const sqlite = parseKesContent(`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);`, "local.sql", { allowAutoDetect: true });
  assert.strictEqual(sqlite.dialect, "sqlite");

  const prisma = parseKesContent(`model User { id Int @id\n email String @unique }`, "schema.prisma", { allowAutoDetect: true });
  assert.strictEqual(prisma.dialect, "prisma");

  const drizzle = parseKesContent(`export const users = pgTable('users', { id: serial('id').primaryKey() });`, "schema.ts", { allowAutoDetect: true });
  assert.strictEqual(drizzle.dialect, "drizzle");

  const py = parseKesContent(`class User(Base):\n    __tablename__ = "users"\n    id = Column(Integer, primary_key=True)`, "models.py", { allowAutoDetect: true });
  assert.strictEqual(py.dialect, "sqlalchemy");
});

test("5. Deterministic layout serialization produces identical JSON regardless of key/note order", () => {
  const a = serializeLayout({
    positions: { orders: [400.4, 80.6], users: [60.2, 50.1] },
    locked: ["users", "orders"],
    notes: [
      { id: "n_999", x: 300, y: 200, text: "Second" },
      { id: "n_111", x: 50, y: 20, text: "First" }
    ]
  });
  const b = serializeLayout({
    positions: { users: [60, 50], orders: [400, 81] },
    locked: ["orders", "users", "orders"],
    notes: [
      { id: "random_abc", x: 50, y: 20, text: "First" },
      { id: "random_xyz", x: 300, y: 200, text: "Second" }
    ]
  });
  assert.strictEqual(a, b);
});

test("6. Layout Diff reports clean coordinate & lock changes and recovers malformed JSON", () => {
  const diff = computeLayoutDiff(
    { positions: { users: [60, 50] }, locked: [] },
    { positions: { users: [240, 50] }, locked: ["users"] }
  );
  assert.strictEqual(diff.hasChanges, true);
  assert.strictEqual(diff.tableChanges.length, 1);
  assert.deepStrictEqual(diff.tableChanges[0].position, { from: [60, 50], to: [240, 50] });
  assert.deepStrictEqual(diff.tableChanges[0].lock, { from: false, to: true });

  const rec = recoverLayout(`-- @kes-layout: {"positions":{"users":[10,20],}};`);
  assert.strictEqual(rec.found, true);
  assert.deepStrictEqual(rec.recovered.positions.users, [10, 20]);
});

console.log(`\nResults: ${passed} passed, ${failed} failed.\n`);
process.exit(failed > 0 ? 1 : 0);