const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { parseKesContent, computeSchemaDiff } = require("../src/core/parser");
const { serializeLayout, computeLayoutDiff, recoverLayout } = require("../src/core/layout");
const { analyzeEffectivePermissions } = require("../src/core/security");
const { supabaseTypesToKes, compareSchemaWithTsTypes, compareSchemaWithOrm } = require("../src/core/drift");
const { generatePrReviewMarkdown } = require("../src/core/prReview");
const { generateMarkdownDocs, generateHtmlDataDictionary } = require("../src/core/docs");
const { analyzeQueryImpact, scanWorkspaceReferences } = require("../src/core/impact");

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

console.log("\nRunning KES Pillar 1, 2 & 3 Test Suite...\n");

// --- Pillar 1 ---
test("1. Real pg_dump file parses with PKs, FKs, RLS & categorized diagnostics", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "pg_dump_sample.sql"), "utf8");
  const res = parseKesContent(raw, "pg_dump_sample.sql", { allowAutoDetect: true, sourceMode: "existing" });
  assert.strictEqual(res.error, undefined, res.error);
  assert.strictEqual(res.dialect, "postgres");
  assert.strictEqual(res.tables.length, 2);
  const categories = new Set(res.diagnostics.map((d) => d.category));
  assert.ok(categories.has("non_structural_dump"));
  assert.ok(categories.has("unsupported_object"));
});

test("2. Real mysqldump with conditional comments & LOCK TABLES parses cleanly", () => {
  const dump = `/*!40101 SET NAMES utf8 */; DROP TABLE IF EXISTS \`customers\`; CREATE TABLE \`customers\` (\`id\` int NOT NULL AUTO_INCREMENT, \`email\` varchar(255) NOT NULL, PRIMARY KEY (\`id\`)) ENGINE=InnoDB; LOCK TABLES \`customers\` WRITE; UNLOCK TABLES;`;
  const res = parseKesContent(dump, "dump.sql", { allowAutoDetect: true, sourceMode: "existing" });
  assert.strictEqual(res.error, undefined, res.error);
  assert.strictEqual(res.dialect, "mysql");
});

test("3. Strict cross-dialect rejection blocks SQLite AUTOINCREMENT inside Postgres .kes", () => {
  const res = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT);`, "bad.kes");
  assert.ok(res.error && res.error.includes("AUTOINCREMENT"));
});

test("4. Auto-detects SQLite, Prisma, Drizzle, and SQLAlchemy in Mode B", () => {
  assert.strictEqual(parseKesContent(`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);`, "local.sql", { allowAutoDetect: true }).dialect, "sqlite");
  assert.strictEqual(parseKesContent(`model User { id Int @id\n email String @unique }`, "schema.prisma", { allowAutoDetect: true }).dialect, "prisma");
  assert.strictEqual(parseKesContent(`export const users = pgTable('users', { id: serial('id').primaryKey() });`, "schema.ts", { allowAutoDetect: true }).dialect, "drizzle");
  assert.strictEqual(parseKesContent(`class User(Base):\n    __tablename__ = "users"\n    id = Column(Integer, primary_key=True)`, "models.py", { allowAutoDetect: true }).dialect, "sqlalchemy");
});

test("5. Deterministic layout serialization produces identical JSON regardless of key/note order", () => {
  const a = serializeLayout({ positions: { orders: [400.4, 80.6], users: [60.2, 50.1] }, locked: ["users", "orders"], notes: [{ id: "n_9", x: 300, y: 200, text: "Second" }, { id: "n_1", x: 50, y: 20, text: "First" }] });
  const b = serializeLayout({ positions: { users: [60, 50], orders: [400, 81] }, locked: ["orders", "users"], notes: [{ id: "a", x: 50, y: 20, text: "First" }, { id: "b", x: 300, y: 200, text: "Second" }] });
  assert.strictEqual(a, b);
});

test("6. Layout Diff reports clean coordinate & lock changes and recovers malformed JSON", () => {
  const diff = computeLayoutDiff({ positions: { users: [60, 50] }, locked: [] }, { positions: { users: [240, 50] }, locked: ["users"] });
  assert.strictEqual(diff.hasChanges, true);
  assert.deepStrictEqual(diff.tableChanges[0].position, { from: [60, 50], to: [240, 50] });
  const rec = recoverLayout(`-- @kes-layout: {"positions":{"users":[10,20],}};`);
  assert.deepStrictEqual(rec.recovered.positions.users, [10, 20]);
});

// --- Pillar 2 ---
test("7. Permission Analyzer distinguishes 42501 missing GRANT vs BLOCKED BY RLS", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");
  assert.strictEqual(analyzeEffectivePermissions(schema, { tableId: "billing_records", role: "anon", operation: "SELECT" }).verdict, "DENIED (42501)");
  assert.strictEqual(analyzeEffectivePermissions(schema, { tableId: "billing_records", role: "authenticated", operation: "SELECT" }).verdict, "BLOCKED BY RLS");
});

test("8. Permission Analyzer catches sensitive 'role' column leak on broad UPDATE and passes column-level GRANT", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");
  assert.strictEqual(analyzeEffectivePermissions(schema, { tableId: "profiles", role: "authenticated", operation: "UPDATE" }).verdict, "SECURITY RISK");
  const fixed = parseKesContent(raw + `\nREVOKE UPDATE ON TABLE public.profiles FROM authenticated;\nGRANT UPDATE (username) ON TABLE public.profiles TO authenticated;\n`, "fixed.kes");
  assert.strictEqual(analyzeEffectivePermissions(fixed, { tableId: "profiles", role: "authenticated", operation: "UPDATE" }).verdict, "ALLOWED (POLICY-GATED)");
});

test("9. Permission Analyzer evaluates RESTRICTIVE policies and BYPASSRLS (service_role)", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");
  const readCheck = analyzeEffectivePermissions(schema, { tableId: "profiles", role: "authenticated", operation: "SELECT" });
  assert.strictEqual(readCheck.verdict, "ALLOWED (POLICY-GATED)");
  assert.ok(readCheck.steps.some((s) => s.stage.includes("Restrictive")));
  assert.strictEqual(analyzeEffectivePermissions(schema, { tableId: "profiles", role: "service_role", operation: "DELETE" }).verdict, "BYPASSES RLS");
});

test("10. Auditor flags UUID-as-TEXT, JSON-vs-JSONB, redundant index, mixed naming & SECURITY DEFINER", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_security_audit.kes"), "utf8");
  const schema = parseKesContent(raw, "supabase_security_audit.kes");
  const msgs = schema.healthIssues.map((i) => i.msg).join("\n");
  assert.ok(msgs.includes("stores a UUID as TEXT"));
  assert.ok(msgs.includes("uses JSON instead of JSONB"));
  assert.ok(msgs.includes("Redundant index 'idx_billing_user'"));
  assert.ok(msgs.includes("Mixed naming convention"));
  assert.ok(msgs.includes("SECURITY DEFINER without 'SET search_path'"));
  assert.ok(msgs.includes("security_invoker = true"));
});

test("11. Auditor flags overly wide tables (40+ columns)", () => {
  const cols = Array.from({ length: 42 }, (_, i) => `    col_${i} INT`).join(",\n");
  const schema = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE huge_tbl (\n    id SERIAL PRIMARY KEY,\n${cols}\n);`, "wide.kes");
  assert.ok(schema.healthIssues.some((i) => i.msg.includes("Wide table anti-pattern")));
});

test("12. Migration diff stamps explicit Trust & Verification Status badges", () => {
  const oldS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY);`, "u.kes");
  const newS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY, bio TEXT NOT NULL);`, "u.kes");
  const diff = computeSchemaDiff(oldS, newS);
  assert.strictEqual(diff.verificationStatus.length, 5);
  assert.ok(diff.verificationStatus.some((s) => s.label === "Generated, not tested"));
});

// --- Pillar 3 ---
test("13. Parses COMMENT ON TABLE/COLUMN, column DEFAULT/CHECK, and CREATE TRIGGER", () => {
  const sql = `
    -- @kes-dialect: postgres
    CREATE TABLE public.orders (
      id SERIAL PRIMARY KEY,
      total NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (total >= 0)
    );
    COMMENT ON TABLE public.orders IS 'Stores customer orders';
    COMMENT ON COLUMN public.orders.total IS 'Order total in USD';
    CREATE TRIGGER trg_orders_audit AFTER INSERT OR UPDATE ON public.orders
      FOR EACH ROW EXECUTE FUNCTION public.log_order_change();
  `;
  const schema = parseKesContent(sql, "orders.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  const tbl = schema.tables[0];
  assert.strictEqual(tbl.comment, "Stores customer orders");
  const totalCol = tbl.columns.find((c) => c.name === "total");
  assert.strictEqual(totalCol.defaultVal, "0");
  assert.strictEqual(totalCol.checkExpr, "total >= 0");
  assert.strictEqual(totalCol.comment, "Order total in USD");
  assert.strictEqual(schema.triggers.length, 1);
  assert.strictEqual(schema.triggers[0].name, "trg_orders_audit");
});

test("14. Supabase database.types.ts drift detection & direct .kes import", () => {
  const sqlRaw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_pro.kes"), "utf8");
  const tsRaw = fs.readFileSync(path.join(__dirname, "..", "samples", "database.types.ts"), "utf8");
  const schema = parseKesContent(sqlRaw, "supabase_pro.kes");
  const drift = compareSchemaWithTsTypes(schema, tsRaw);

  assert.strictEqual(drift.error, undefined, drift.error);
  assert.strictEqual(drift.isDrifted, true);
  assert.ok(drift.missingInTypes.includes("storage.objects"), "Expected missing storage.objects");
  assert.ok(drift.extraInTypes.includes("legacy_logs"), "Expected stale legacy_logs");
  assert.ok(drift.columnDrifts.some((d) => d.column === "sku" && d.kind === "missing_in_types"));
  assert.ok(drift.columnDrifts.some((d) => d.column === "total" && d.kind === "nullable_mismatch"));
  assert.ok(drift.relationshipDrifts.some((d) => d.kind === "stale_in_types"));

  const kesOut = supabaseTypesToKes(tsRaw);
  const reParsed = parseKesContent(kesOut, "imported.kes");
  assert.strictEqual(reParsed.error, undefined, reParsed.error);
  assert.ok(reParsed.tables.length >= 4);
});

test("15. PR Schema Review Markdown includes changes, security, lock hazards & rollback notes", () => {
  const oldS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE orders (id SERIAL PRIMARY KEY);`, "o.kes");
  const newS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE orders (id SERIAL PRIMARY KEY, status TEXT NOT NULL);`, "o.kes");
  const diff = computeSchemaDiff(oldS, newS);
  const md = generatePrReviewMarkdown({ schema: newS, diff });
  assert.ok(md.includes("## 🔍 KES Schema Review"));
  assert.ok(md.includes("+ orders.status"));
  assert.ok(md.includes("LOCK / FAILURE RISK"));
  assert.ok(md.includes("Rollback added column"));
});

test("16. Markdown & searchable HTML Data Dictionary include comments, DEFAULT/CHECK, RLS & Mermaid", () => {
  const sql = `
    -- @kes-dialect: postgres
    CREATE TABLE public.orders (id SERIAL PRIMARY KEY, total NUMERIC(10,2) DEFAULT 0 CHECK (total >= 0));
    COMMENT ON TABLE public.orders IS 'Order table docs';
    ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "own_orders" ON public.orders FOR SELECT TO authenticated USING (true);
  `;
  const schema = parseKesContent(sql, "docs.kes");
  const md = generateMarkdownDocs(schema);
  assert.ok(md.includes("```mermaid"));
  assert.ok(md.includes("Order table docs"));
  assert.ok(md.includes("total >= 0"));
  assert.ok(md.includes("own_orders"));

  const html = generateHtmlDataDictionary(schema);
  assert.ok(html.includes("<title>KES Data Dictionary"));
  assert.ok(html.includes("Filter tables, columns, notes"));
});

test("17. Query Impact Analyzer detects read/write tables, joins, index checks, RLS & triggers", () => {
  const sql = `
    -- @kes-dialect: postgres
    CREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL);
    CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id), total NUMERIC(10,2));
    ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "read_orders" ON orders FOR SELECT TO authenticated USING (true);
    CREATE TRIGGER trg_upd AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION audit_orders();
  `;
  const schema = parseKesContent(sql, "q.kes");
  const selImpact = analyzeQueryImpact(schema, "SELECT u.email, o.total FROM orders o JOIN users u ON u.id = o.user_id WHERE o.total > 10;");
  assert.ok(selImpact.readTables.includes("orders") && selImpact.readTables.includes("users"));
  assert.strictEqual(selImpact.affectedPolicies.length, 1);
  assert.ok(selImpact.indexChecks.some((ic) => ic.column === "orders.user_id" && ic.indexed === false));

  const updImpact = analyzeQueryImpact(schema, "UPDATE orders SET total = 99 WHERE id = 1;");
  assert.ok(updImpact.writeTables.includes("orders"));
  assert.strictEqual(updImpact.affectedTriggers.length, 1);

  const refs = scanWorkspaceReferences(path.join(__dirname, "..", "samples"), "orders", "total");
  assert.ok(refs.length >= 1);
});

test("18. ORM-vs-SQL Consistency Checker detects missing tables & field drift", () => {
  const sqlSchema = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL, bio TEXT);\nCREATE TABLE audit_logs (id SERIAL PRIMARY KEY);`, "db.kes");
  const prismaSchema = parseKesContent(`model users {\n  id Int @id\n  email String?\n}`, "schema.prisma", { allowAutoDetect: true });
  const report = compareSchemaWithOrm(sqlSchema, prismaSchema);
  assert.strictEqual(report.isDrifted, true);
  assert.ok(report.missingInOrm.includes("audit_logs"));
  assert.ok(report.columnDrifts.some((d) => d.kind === "missing_in_orm" && d.detail.includes("bio")));
  assert.ok(report.columnDrifts.some((d) => d.kind === "nullable_mismatch" && d.detail.includes("email")));
});

console.log(`\nResults: ${passed} passed, ${failed} failed.\n`);
process.exit(failed > 0 ? 1 : 0);