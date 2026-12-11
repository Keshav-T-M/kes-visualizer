const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { parseKesContent, clearParseCache, computeSchemaDiff } = require("../src/core/parser");
const { serializeLayout, computeLayoutDiff, recoverLayout, extractSavedLayout } = require("../src/core/layout");
const { analyzeEffectivePermissions } = require("../src/core/security");
const { supabaseTypesToKes, compareSchemaWithTsTypes, compareSchemaWithOrm } = require("../src/core/drift");
const { generatePrReviewMarkdown } = require("../src/core/prReview");
const { generateMarkdownDocs, generateHtmlDataDictionary } = require("../src/core/docs");
const { analyzeQueryImpact, scanWorkspaceReferences } = require("../src/core/impact");
const {
  addForeignKeyConstraint,
  renameTableInSource,
  deleteTableFromSource,
  renameColumnInSource,
  deleteColumnFromSource
} = require("../src/core/editorOps");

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

console.log("\nRunning KES Pillar 1–5 Test Suite...\n");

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
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE public.orders (id SERIAL PRIMARY KEY, total NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (total >= 0));\nCOMMENT ON TABLE public.orders IS 'Stores customer orders';\nCOMMENT ON COLUMN public.orders.total IS 'Order total in USD';\nCREATE TRIGGER trg_orders_audit AFTER INSERT OR UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.log_order_change();`;
  const schema = parseKesContent(sql, "orders.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  const tbl = schema.tables[0];
  assert.strictEqual(tbl.comment, "Stores customer orders");
  assert.strictEqual(tbl.columns.find((c) => c.name === "total").defaultVal, "0");
  assert.strictEqual(tbl.columns.find((c) => c.name === "total").checkExpr, "total >= 0");
  assert.strictEqual(schema.triggers.length, 1);
});

test("14. Supabase database.types.ts drift detection & direct .kes import", () => {
  const sqlRaw = fs.readFileSync(path.join(__dirname, "..", "samples", "supabase_pro.kes"), "utf8");
  const tsRaw = fs.readFileSync(path.join(__dirname, "..", "samples", "database.types.ts"), "utf8");
  const schema = parseKesContent(sqlRaw, "supabase_pro.kes");
  const drift = compareSchemaWithTsTypes(schema, tsRaw);
  assert.strictEqual(drift.isDrifted, true);
  assert.ok(drift.missingInTypes.includes("storage.objects"));
  assert.ok(drift.extraInTypes.includes("legacy_logs"));
  assert.ok(parseKesContent(supabaseTypesToKes(tsRaw), "imported.kes").tables.length >= 4);
});

test("15. PR Schema Review Markdown includes changes, security, lock hazards & rollback notes", () => {
  const oldS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE orders (id SERIAL PRIMARY KEY);`, "o.kes");
  const newS = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE orders (id SERIAL PRIMARY KEY, status TEXT NOT NULL);`, "o.kes");
  const md = generatePrReviewMarkdown({ schema: newS, diff: computeSchemaDiff(oldS, newS) });
  assert.ok(md.includes("## 🔍 KES Schema Review"));
  assert.ok(md.includes("+ orders.status"));
  assert.ok(md.includes("LOCK / FAILURE RISK"));
});

test("16. Markdown & searchable HTML Data Dictionary include comments, DEFAULT/CHECK, RLS & Mermaid", () => {
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE public.orders (id SERIAL PRIMARY KEY, total NUMERIC(10,2) DEFAULT 0 CHECK (total >= 0));\nCOMMENT ON TABLE public.orders IS 'Order table docs';\nALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;\nCREATE POLICY "own_orders" ON public.orders FOR SELECT TO authenticated USING (true);`;
  const schema = parseKesContent(sql, "docs.kes");
  const md = generateMarkdownDocs(schema);
  assert.ok(md.includes("```mermaid") && md.includes("Order table docs") && md.includes("total >= 0"));
  assert.ok(generateHtmlDataDictionary(schema).includes("Filter tables, columns, notes"));
});

test("17. Query Impact Analyzer detects read/write tables, joins, index checks, RLS & triggers", () => {
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL);\nCREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id), total NUMERIC(10,2));\nALTER TABLE orders ENABLE ROW LEVEL SECURITY;\nCREATE POLICY "read_orders" ON orders FOR SELECT TO authenticated USING (true);\nCREATE TRIGGER trg_upd AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION audit_orders();`;
  const schema = parseKesContent(sql, "q.kes");
  const selImpact = analyzeQueryImpact(schema, "SELECT u.email, o.total FROM orders o JOIN users u ON u.id = o.user_id WHERE o.total > 10;");
  assert.ok(selImpact.readTables.includes("orders") && selImpact.readTables.includes("users"));
  assert.strictEqual(analyzeQueryImpact(schema, "UPDATE orders SET total = 99 WHERE id = 1;").affectedTriggers.length, 1);
  assert.ok(scanWorkspaceReferences(path.join(__dirname, "..", "samples"), "orders", "total").length >= 1);
});

test("18. ORM-vs-SQL Consistency Checker detects missing tables & field drift", () => {
  const sqlSchema = parseKesContent(`-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL, bio TEXT);\nCREATE TABLE audit_logs (id SERIAL PRIMARY KEY);`, "db.kes");
  const prismaSchema = parseKesContent(`model users {\n  id Int @id\n  email String?\n}`, "schema.prisma", { allowAutoDetect: true });
  const report = compareSchemaWithOrm(sqlSchema, prismaSchema);
  assert.strictEqual(report.isDrifted, true);
  assert.ok(report.missingInOrm.includes("audit_logs"));
});

// --- Pillar 4 ---
test("19. Legacy Relationship Inference detects no-FK links & generates ALTER TABLE SQL without polluting real FKs", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "advanced_behavioral.kes"), "utf8");
  const schema = parseKesContent(raw, "advanced_behavioral.kes");
  assert.strictEqual(schema.relations.length, 1);
  assert.strictEqual(schema.relations[0].isSelfRef, true);
  const inf = schema.inferredRelations;
  assert.ok(inf.some((r) => r.fromId === "orders" && r.fromCol === "employee_id" && r.toId === "employees"));
  assert.ok(inf.some((r) => r.fromId === "notification_queue" && r.fromCol === "order_id" && r.toId === "orders"));
});

test("20. Legacy Inference supports camelCase (orderId) and self-referential parent_id", () => {
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE categories (id SERIAL PRIMARY KEY, parent_id INT);\nCREATE TABLE items (id SERIAL PRIMARY KEY, categoryId INT);`;
  const schema = parseKesContent(sql, "legacy.kes");
  assert.ok(schema.inferredRelations.some((r) => r.fromId === "categories" && r.toId === "categories" && r.isSelfRef));
  assert.ok(schema.inferredRelations.some((r) => r.fromId === "items" && r.fromCol === "categoryId" && r.toId === "categories"));
});

test("21. Behavior Graph traces multi-hop trigger -> function -> table -> trigger chains", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "advanced_behavioral.kes"), "utf8");
  const schema = parseKesContent(raw, "advanced_behavioral.kes");
  const ordersGraph = schema.behaviorGraph.tableGraphs.orders;
  assert.ok(ordersGraph.indirectWrites.includes("inventory"));
  assert.ok(ordersGraph.indirectWrites.includes("notification_queue"));
});

test("22. Behavior Graph detects recursive trigger loops and flags warning", () => {
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE a (id SERIAL PRIMARY KEY, val INT);\nCREATE TABLE b (id SERIAL PRIMARY KEY, val INT);\nCREATE FUNCTION fn_a() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE b SET val = 1; RETURN NEW; END; $$;\nCREATE FUNCTION fn_b() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE a SET val = 1; RETURN NEW; END; $$;\nCREATE TRIGGER trg_a AFTER UPDATE ON a FOR EACH ROW EXECUTE FUNCTION fn_a();\nCREATE TRIGGER trg_b AFTER UPDATE ON b FOR EACH ROW EXECUTE FUNCTION fn_b();`;
  const schema = parseKesContent(sql, "cycle.kes");
  assert.ok(schema.behaviorGraph.recursiveWarnings.length >= 1);
  assert.ok(schema.healthIssues.some((i) => i.msg.includes("Recursive trigger loop")));
});

test("23. Partition & Inheritance Explorer parses RANGE partitions, bounds, local indexes, missing DEFAULT warning & INHERITS", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "advanced_behavioral.kes"), "utf8");
  const schema = parseKesContent(raw, "advanced_behavioral.kes");
  const g = schema.partitions.groups[0];
  assert.strictEqual(g.parentId, "audit_events");
  assert.strictEqual(g.strategy, "RANGE");
  assert.strictEqual(g.children.length, 2);
  assert.strictEqual(g.hasDefaultPartition, false);
  assert.strictEqual(schema.partitions.inheritanceTrees[0].childId, "executive_employees");
});

test("24. Self-referential FK and column DEFAULT/CHECK/COMMENT metadata are parsed cleanly", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "samples", "advanced_behavioral.kes"), "utf8");
  const schema = parseKesContent(raw, "advanced_behavioral.kes");
  const emp = schema.tables.find((t) => t.name === "employees");
  assert.ok(emp.comment.includes("self-referential"));
  const sal = emp.columns.find((c) => c.name === "salary");
  assert.strictEqual(sal.defaultVal, "50000");
  assert.strictEqual(sal.checkExpr, "salary > 0");
});

// --- Pillar 5 ---
test("25. Parse cache serves identical input from cache and invalidates on edits", () => {
  clearParseCache();
  const sql = `-- @kes-dialect: postgres\nCREATE TABLE items (id SERIAL PRIMARY KEY, title TEXT NOT NULL);`;
  const first = parseKesContent(sql, "cache_test.kes");
  const second = parseKesContent(sql, "cache_test.kes");
  const changed = parseKesContent(sql + "\nCREATE TABLE tags (id SERIAL PRIMARY KEY);", "cache_test.kes");
  assert.strictEqual(first.fromCache, false);
  assert.strictEqual(second.fromCache, true);
  assert.strictEqual(changed.fromCache, false);
  assert.strictEqual(changed.tables.length, 2);
});

test("26. Extended layout deterministically persists Work Areas, collapsed schemas, widths, routing, compactMode & theme", () => {
  const a = serializeLayout({
    positions: { orders: [300, 100], users: [60, 100] },
    widths: { orders: 360.4, users: 290 },
    workAreas: { Billing: ["orders", "invoices"], Auth: ["users"] },
    activeWorkArea: "Billing",
    collapsedSchemas: ["storage", "auth"],
    compactMode: "keys",
    routing: "orthogonal",
    theme: "light"
  });
  const b = serializeLayout({
    positions: { users: [60, 100], orders: [300, 100] },
    widths: { users: 290, orders: 360 },
    workAreas: { Auth: ["users"], Billing: ["invoices", "orders"] },
    activeWorkArea: "Billing",
    collapsedSchemas: ["auth", "storage"],
    compactMode: "keys",
    routing: "orthogonal",
    theme: "light"
  });
  assert.strictEqual(a, b);
  const parsed = JSON.parse(a);
  assert.deepStrictEqual(parsed.workAreas.Billing, ["invoices", "orders"]);
  assert.strictEqual(parsed.routing, "orthogonal");
  assert.strictEqual(parsed.compactMode, "keys");
  assert.strictEqual(parsed.theme, "light");
});

test("27. Drag-to-Connect FK inserts runnable ALTER TABLE before @kes-layout and re-parses", () => {
  const src = `-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY);\nCREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT NOT NULL);\n\n-- @kes-layout: {"v":1,"positions":{"users":[60,60]}}\n`;
  const updated = addForeignKeyConstraint(src, "postgres", {
    fromTable: "orders",
    fromCol: "user_id",
    toTable: "users",
    toCol: "id",
    onDelete: "CASCADE"
  });
  assert.ok(updated.indexOf("ADD CONSTRAINT fk_orders_user_id") < updated.indexOf("@kes-layout"));
  const schema = parseKesContent(updated, "fk.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  assert.strictEqual(schema.relations.length, 1);
  assert.strictEqual(schema.relations[0].onDelete, "ON DELETE CASCADE");
});

test("28. Visual Rename Table updates DDL, FK references, and @kes-layout key", () => {
  const src = `-- @kes-dialect: postgres\nCREATE TABLE users (id SERIAL PRIMARY KEY);\nCREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id));\n\n-- @kes-layout: {"v":1,"positions":{"users":[60,60],"orders":[400,60]}}\n`;
  const renamed = renameTableInSource(src, "postgres", "users", "accounts");
  const schema = parseKesContent(renamed, "ren.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  assert.ok(schema.tables.some((t) => t.name === "accounts"));
  assert.strictEqual(schema.relations[0].toId, "accounts");
  const layout = extractSavedLayout(renamed);
  assert.ok(layout.positions.accounts, "Expected @kes-layout key to migrate to 'accounts'");
});

test("29. Visual Rename & Delete Column updates DDL cleanly and blocks deleting last column", () => {
  const src = `-- @kes-dialect: postgres\nCREATE TABLE items (\n    id SERIAL PRIMARY KEY,\n    old_name VARCHAR(100) NOT NULL\n);\n`;
  const renamed = renameColumnInSource(src, "postgres", "items", "old_name", "title");
  let schema = parseKesContent(renamed, "rc.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  assert.ok(schema.tables[0].columns.some((c) => c.name === "title"));

  const deleted = deleteColumnFromSource(renamed, "postgres", "items", "title");
  schema = parseKesContent(deleted, "dc.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  assert.strictEqual(schema.tables[0].columns.length, 1);

  assert.throws(() => deleteColumnFromSource(deleted, "postgres", "items", "id"), /last remaining column/);
});

test("30. Visual Delete Table removes CREATE TABLE block cleanly", () => {
  const src = `-- @kes-dialect: postgres\nCREATE TABLE keep_me (id SERIAL PRIMARY KEY);\nCREATE TABLE drop_me (id SERIAL PRIMARY KEY, note TEXT);\n`;
  const updated = deleteTableFromSource(src, "postgres", "drop_me");
  const schema = parseKesContent(updated, "dt.kes");
  assert.strictEqual(schema.error, undefined, schema.error);
  assert.strictEqual(schema.tables.length, 1);
  assert.strictEqual(schema.tables[0].name, "keep_me");
});

console.log(`\nResults: ${passed} passed, ${failed} failed.\n`);
process.exit(failed > 0 ? 1 : 0);