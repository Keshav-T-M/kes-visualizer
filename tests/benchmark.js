const { parseKesContent, clearParseCache } = require("../src/core/parser");

function generateSyntheticSchema(tableCount) {
  const schemas = ["public", "auth", "billing", "analytics", "inventory"];
  const lines = ["-- @kes-dialect: postgres"];

  for (let i = 1; i <= tableCount; i++) {
    const schema = schemas[(i - 1) % schemas.length];
    const fkLine =
      i > 1
        ? `,\n    parent_id INT REFERENCES ${schemas[(i - 2) % schemas.length]}.tbl_${i - 1}(id) ON DELETE CASCADE`
        : "";

    lines.push(
      `CREATE TABLE ${schema}.tbl_${i} (`,
      `    id SERIAL PRIMARY KEY,`,
      `    code VARCHAR(64) NOT NULL UNIQUE,`,
      `    amount NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),`,
      `    created_at TIMESTAMPTZ NOT NULL DEFAULT now()${fkLine}`,
      `);`
    );

    if (i % 5 === 0) {
      lines.push(`CREATE INDEX idx_tbl_${i}_parent ON ${schema}.tbl_${i} (parent_id);`);
    }
  }

  return lines.join("\n");
}

const TARGETS = [
  { tables: 50, maxMs: 500 },
  { tables: 100, maxMs: 1000 },
  { tables: 250, maxMs: 2000 },
  { tables: 500, maxMs: 4000 },
  { tables: 1000, maxMs: 6000 }
];

console.log("\nRunning KES Large-Schema Performance Benchmark (Cold + Cached)...\n");
let failed = 0;

for (const { tables, maxMs } of TARGETS) {
  clearParseCache();
  const sql = generateSyntheticSchema(tables);

  const t0 = performance.now();
  const cold = parseKesContent(sql, `bench_${tables}.kes`);
  const coldMs = performance.now() - t0;

  const t1 = performance.now();
  const warm = parseKesContent(sql, `bench_${tables}.kes`);
  const warmMs = performance.now() - t1;

  const ok = !cold.error && cold.tables.length === tables && coldMs <= maxMs && warm.fromCache === true;
  if (!ok) failed++;

  console.log(
    `  ${ok ? "PASS" : "FAIL"}  ${String(tables).padStart(4)} tables | cold: ${coldMs.toFixed(1).padStart(6)} ms (target <${maxMs} ms) | cached: ${warmMs.toFixed(2).padStart(5)} ms | links: ${cold.relations?.length || 0}`
  );
}

console.log(`\nBenchmark result: ${failed === 0 ? "ALL TARGETS MET" : `${failed} target(s) missed`}.\n`);
process.exit(failed > 0 ? 1 : 0);