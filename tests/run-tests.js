const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { parseKesContent, computeSchemaDiff } = require("../src/core/parser");
const { serializeLayout, computeLayoutDiff, recoverLayout } = require("../src/core/layout");
const { analyzeEffectivePermissions } = require("../src/core/security");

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

console.log("\nRunning KES Pillar 1 & Pillar 2 Test Suite...\n");

// --- Pillar 1 Tests ---
test("1. Real pg_dump file parses with PKs, FKs, RLS & categorized diagnostics", () => {
  const dumpPath = path.join(__dirname, "..", "samples", "pg_dump_sample.sql");
  const raw = fs.readFileSync(dumpPath, "utf8");
  const res = parseKesContent(raw, "pg_dump_sample.sql", { allowAutoDetect: true, sourceMode: "existing" });
  assert.strictEqual(res.error, undefined, res.error);
  assert.strictEqual(res.dialect, "postgres");
  assert.strictEqual(res.tables.length, 2);
  assert.strictEqual(res.relations.length, 1);
  const categories = new Set(res.diagnostics.map((d) => d.category));
  assert.ok(categories.has("non_structural_dump"));
  assert.ok(categories.has("unsupported_object"));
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
});

test("3. Strict cross-dialect rejection blocks SQLite AUTOINCREMENT inside Postgres .kes", () => {
  const bad = `-- @kes-dialect: postgres\nCREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT);`;
  const res = parseKesContent(bad, "invalid_sqlite.kes");
  assert.ok(res.error && res.error.includes("AUTOINCREMENT"));
});

test("4. Auto-detects SQLite, Prisma, Drizzle, and SQLAlchemy in Mode B", () => {
  assert.strictEqual(parseKesContent(`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);`, "local.sql", { allowAutoDetect: true }).dialect, "sqlite");
  assert.strictEqual(parseKesContent(`model User { id Int @id\n email String @unique }`, "schema.prisma", { allowAutoDetect: true }).dialect, "prisma");
  assert.strictEqual(parseKesContent(`export const users = pgTable('users', { id: serial('id').primaryKey() });`, "schema.ts", { allowAutoDetect: true }).dialect, "drizzle");
  assert.strictEqual(parseKesContent(`class User(Base):\n    __tablename__ = "users"\n    id = Column(Integer, primary_key=True)`, "models.py", { allowAutoDetect: true }).dialect, "sqlalchemy");
});

test("5. Deterministic layout serialization produces identical JSON regardless of key/note order", () => {
  const a = serializeLayout({
    positions: { orders: [400.4, 80.6], users: [60.2, 50.1] },
    locked: ["users", "orders"],
    notes: [{ id: "n_999", x: 300, y: 200, text: "Second" }, { id: "n_111", x: 50, y: 20, text: "First" }]
  });
  const b = serializeLayout({
    positions: { users: [60, 50], orders: [400, 81] },
    locked: ["orders", "users"],
    notes: [{ id: "a", x: 50, y: 20, text: "First" }, { id: "b", x: 300, y: 200, text: "Second" }]
  });
  assert.strictEqual(a, b);
});

test("6. Layout Diff reports clean coordinate & lock changes and recovers malformed JSON", () => {
  const diff = computeLayoutDiff({ positions: { users: [60, 50] }, locked: [] }, { positions: { users: [240, 50] }, locked: ["users"] });
  assert.strictEqual(diff.hasChanges, true);
  assert.deepStrictEqual(diff.tableChanges[0].position, { from: [60, 50], to: [240, 50] });
  const rec = recoverLayout(`-- @kes-layout: {"positions":{"users":[10,20],}};`);
  assert.deepStrictEqual(rec.recovered.positions.users, [10, 20]);
});

// --- Pillar 2 Tests ---
test("7. Permission Analyzer distinguishes 42501 missing GRANT vs BLOCKED BY RLS", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");
  assert.strictEqual(schema.error, undefined, schema.error);

  const anonBilling = analyzeEffectivePermissions(schema, {
    tableId: "billing_records",
    role: "anon",
    operation: "SELECT",
    assumeSupabaseDefaults: true
  });
  assert.strictEqual(anonBilling.verdict, "DENIED (42501)");

  const authBilling = analyzeEffectivePermissions(schema, {
    tableId: "billing_records",
    role: "authenticated",
    operation: "SELECT",
    assumeSupabaseDefaults: true
  });
  assert.strictEqual(authBilling.verdict, "BLOCKED BY RLS");
});

test("8. Permission Analyzer catches sensitive 'role' column leak on broad UPDATE and passes column-level GRANT", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");

  const risky = analyzeEffectivePermissions(schema, {
    tableId: "profiles",
    role: "authenticated",
    operation: "UPDATE",
    assumeSupabaseDefaults: true
  });
  assert.strictEqual(risky.verdict, "SECURITY RISK");
  assert.ok(risky.recommendations.some((r) => r.fixSql.includes("REVOKE UPDATE")));

  // Now apply the column-level fix and verify the leak disappears
  const fixedRaw = raw + `\nREVOKE UPDATE ON TABLE public.profiles FROM authenticated;\nGRANT UPDATE (username) ON TABLE public.profiles TO authenticated;\n`;
  const fixedSchema = parseKesContent(fixedRaw, "fixed.kes");
  const safe = analyzeEffectivePermissions(fixedSchema, {
    tableId: "profiles",
    role: "authenticated",
    operation: "UPDATE",
    assumeSupabaseDefaults: true
  });
  assert.strictEqual(safe.verdict, "ALLOWED (POLICY-GATED)");
});

test("9. Permission Analyzer evaluates RESTRICTIVE policies and BYPASSRLS (service_role)", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");

  const readCheck = analyzeEffectivePermissions(schema, {
    tableId: "profiles",
    role: "authenticated",
    operation: "SELECT",
    assumeSupabaseDefaults: true
  });
  assert.strictEqual(readCheck.verdict, "ALLOWED (POLICY-GATED)");
  assert.ok(readCheck.steps.some((s) => s.stage.includes("Restrictive")));

  const svc = analyzeEffectivePermissions(schema, {
    tableId: "profiles",
    role: "service_role",
    operation: "DELETE",
    assumeSupabaseDefaults: true
  });
  assert.strictEqual(svc.verdict, "BYPASSES RLS");
});

test("10. Auditor flags UUID-as-TEXT, JSON-vs-JSONB, redundant index, mixed naming & SECURITY DEFINER", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");
  const msgs = schema.healthIssues.map((i) => i.msg).join("\n");

  assert.ok(msgs.includes("stores a UUID as TEXT"), "Expected UUID-as-TEXT warning");
  assert.ok(msgs.includes("uses JSON instead of JSONB"), "Expected JSON-vs-JSONB warning");
  assert.ok(msgs.includes("Redundant index 'idx_billing_user'"), "Expected redundant prefix index warning");
  assert.ok(msgs.includes("Mixed naming convention"), "Expected mixed snake/camel warning");
  assert.ok(msgs.includes("SECURITY DEFINER without 'SET search_path'"), "Expected SECURITY DEFINER warning");
  assert.ok(msgs.includes("security_invoker = true"), "Expected view security_invoker warning");
});

test("11. Auditor flags overly wide tables (40+ columns)", () => {
  const cols = Array.from({ length: 42 }, (_, i) => `    col_${i} INT`).join(",\n");
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE huge_tbl (\n    id SERIAL PRIMARY KEY,\n${cols}\n);`;
  const schema = parseKesContent(sql, "wide.kes");
  assert.ok(schema.healthIssues.some((i) => i.msg.includes("Wide table anti-pattern")));
});

test("12. Migration diff stamps explicit Trust & Verification Status badges", () => {
  const oldS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY);`, "u.kes");
  const newS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY, bio TEXT NOT NULL);`, "u.kes");
  const diff = computeSchemaDiff(oldS, newS);
  assert.ok(Array.isArray(diff.verificationStatus) && diff.verificationStatus.length === 5);
  assert.ok(diff.verificationStatus.some((s) => s.label === "Generated, not tested"));
  assert.ok(diff.verificationStatus.some((s) => s.label === "Static validation passed"));
  assert.ok(diff.verificationStatus.some((s) => s.label === "Production compatibility not verified"));
});

console.log(`\nResults: ${passed} passed, ${failed} failed.\n`);
process.exit(failed > 0 ? 1 : 0);