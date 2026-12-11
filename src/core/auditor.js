const { findSensitiveColumns, analyzeEffectivePermissions } = require("./security");

function detectCircularDeps(relations) {
  const adj = new Map();
  relations.forEach((r) => {
    if (r.broken || r.fromId === r.toId) return;
    if (!adj.has(r.fromId)) adj.set(r.fromId, new Set());
    adj.get(r.fromId).add(r.toId);
  });

  const visited = new Set();
  const stack = new Set();
  const cycles = [];

  function dfs(node, pathArr) {
    visited.add(node);
    stack.add(node);
    for (const next of adj.get(node) || []) {
      if (!visited.has(next)) dfs(next, [...pathArr, next]);
      else if (stack.has(next)) {
        const idx = pathArr.indexOf(next);
        if (idx !== -1) cycles.push([...pathArr.slice(idx), next].join(" -> "));
      }
    }
    stack.delete(node);
  }

  for (const node of adj.keys()) {
    if (!visited.has(node)) dfs(node, [node]);
  }
  return cycles;
}

function isPrefixOf(shorter, longer) {
  if (shorter.length > longer.length) return false;
  for (let i = 0; i < shorter.length; i++) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
}

function auditSchema(ctx) {
  const {
    dialect,
    isSqlDialect,
    tablesMap,
    relations,
    indexes = [],
    rlsTables = new Set(),
    securityModel = {},
    initialIssues = []
  } = ctx;

  const issues = [...initialIssues];
  const tables = Array.from(tablesMap.values());
  const nonViews = tables.filter((t) => !t.isView);
  const anyRlsUsed = rlsTables.size > 0;

  let snakeCount = 0;
  let camelCount = 0;
  const camelSamples = [];
  const snakeSamples = [];

  for (const tbl of nonViews) {
    // 1. Missing Primary Key
    if (!tbl.columns.some((c) => c.pk)) {
      issues.push({
        severity: "warn",
        category: "schema",
        table: tbl.id,
        msg: `Table '${tbl.id}' has no Primary Key.`,
        fixSql: isSqlDialect ? `ALTER TABLE ${tbl.id} ADD PRIMARY KEY (${tbl.columns[0]?.name || "id"});` : ""
      });
    }

    // 2. Overly Wide Table (40+ columns)
    if (tbl.columns.length >= 40) {
      issues.push({
        severity: "warn",
        category: "anti_pattern",
        table: tbl.id,
        msg: `Wide table anti-pattern: '${tbl.id}' has ${tbl.columns.length} columns (40+ threshold). Consider normalizing into sub-tables.`,
        fixSql: ""
      });
    }

    // Track naming style
    if (tbl.name.includes("_")) {
      snakeCount++;
      if (snakeSamples.length < 2) snakeSamples.push(tbl.name);
    } else if (/[a-z][A-Z]/.test(tbl.name)) {
      camelCount++;
      if (camelSamples.length < 2) camelSamples.push(tbl.name);
    }

    for (const col of tbl.columns) {
      if (col.name.includes("_")) {
        snakeCount++;
        if (snakeSamples.length < 2) snakeSamples.push(`${tbl.name}.${col.name}`);
      } else if (/[a-z][A-Z]/.test(col.name)) {
        camelCount++;
        if (camelSamples.length < 2) camelSamples.push(`${tbl.name}.${col.name}`);
      }

      // 3. Unindexed Foreign Key
      if (col.fk && !col.indexed) {
        const idxName = `idx_${tbl.name}_${col.name}`.replace(/[^A-Za-z0-9_]/g, "_");
        issues.push({
          severity: "warn",
          category: "performance",
          table: tbl.id,
          msg: `Foreign key '${tbl.id}.${col.name}' has no explicit index (can slow JOINs/deletes).`,
          fixSql: isSqlDialect ? `CREATE INDEX ${idxName} ON ${tbl.id} (${col.name});` : ""
        });
      }

      // 4. Anti-Pattern: UUID stored as TEXT / VARCHAR in PostgreSQL
      if (
        dialect === "postgres" &&
        /(?:^uuid$|_uuid$|_guid$)/i.test(col.name) &&
        /^(?:TEXT|VARCHAR|CHARACTER\s+VARYING|CHAR)/i.test(col.type)
      ) {
        issues.push({
          severity: "warn",
          category: "anti_pattern",
          table: tbl.id,
          msg: `Anti-pattern: '${tbl.id}.${col.name}' stores a UUID as ${col.type} instead of native UUID (wastes storage & slows indexes).`,
          fixSql: `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} TYPE UUID USING ${col.name}::uuid;`
        });
      }

      // 5. Anti-Pattern: JSON instead of JSONB in PostgreSQL
      if (dialect === "postgres" && /^JSON$/i.test(col.type.trim())) {
        issues.push({
          severity: "warn",
          category: "anti_pattern",
          table: tbl.id,
          msg: `Anti-pattern: '${tbl.id}.${col.name}' uses JSON instead of JSONB in PostgreSQL (JSONB supports GIN indexing and faster queries).`,
          fixSql: `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} TYPE JSONB USING ${col.name}::jsonb;`
        });
      }
    }

    // 6. RLS checks (PostgreSQL)
    if (dialect === "postgres") {
      if (anyRlsUsed && !tbl.rlsEnabled && tbl.schema === "public") {
        issues.push({
          severity: "warn",
          category: "security",
          table: tbl.id,
          msg: `Public table '${tbl.id}' does not have Row-Level Security (RLS) enabled.`,
          fixSql: `ALTER TABLE ${tbl.id} ENABLE ROW LEVEL SECURITY;`
        });
      }

      if (tbl.rlsEnabled && tbl.policyCount === 0) {
        issues.push({
          severity: "warn",
          category: "security",
          table: tbl.id,
          msg: `Table '${tbl.id}' has RLS enabled but 0 policies (all non-bypass roles are blocked).`,
          fixSql: `CREATE POLICY "Allow authenticated read on ${tbl.name}" ON ${tbl.id} FOR SELECT TO authenticated USING (true);`
        });
      }

      // 7. Column-level sensitive UPDATE escalation check via security engine
      if (findSensitiveColumns(tbl).length > 0 && (anyRlsUsed || (securityModel.privileges || []).length > 0)) {
        const evalRes = analyzeEffectivePermissions(
          { tables, securityModel },
          { tableId: tbl.id, role: "authenticated", operation: "UPDATE", assumeSupabaseDefaults: true }
        );
        const colFail = (evalRes.steps || []).find((s) => s.stage === "Column-Level Privilege Audit" && s.status === "fail");
        if (colFail) {
          issues.push({
            severity: "error",
            category: "security",
            table: tbl.id,
            msg: `${tbl.id}: ${colFail.detail}`,
            fixSql: evalRes.recommendations?.[0]?.fixSql || ""
          });
        }
      }
    }
  }

  // 8. Redundant & Overlapping Indexes
  const indexesByTable = new Map();
  for (const idx of indexes) {
    if (!indexesByTable.has(idx.tableKey)) indexesByTable.set(idx.tableKey, []);
    indexesByTable.get(idx.tableKey).push(idx);
  }

  for (const [tableKey, tblIndexes] of indexesByTable.entries()) {
    const tbl = nonViews.find((t) => t.id.toLowerCase() === tableKey || t.name.toLowerCase() === tableKey);
    const singlePkCols = tbl
      ? tbl.columns.filter((c) => c.pk && tbl.columns.filter((x) => x.pk).length === 1).map((c) => c.name.toLowerCase())
      : [];

    for (let i = 0; i < tblIndexes.length; i++) {
      const a = tblIndexes[i];
      if (a.columns.length === 1 && singlePkCols.includes(a.columns[0])) {
        issues.push({
          severity: "warn",
          category: "performance",
          table: tbl ? tbl.id : a.tableId,
          msg: `Redundant index '${a.name}' on (${a.columns.join(", ")}) duplicates the Primary Key index.`,
          fixSql: `DROP INDEX IF EXISTS ${a.name};`
        });
        continue;
      }

      for (let j = 0; j < tblIndexes.length; j++) {
        if (i === j) continue;
        const b = tblIndexes[j];
        if (a.unique) continue;
        if (a.method === b.method && a.columns.length < b.columns.length && isPrefixOf(a.columns, b.columns)) {
          issues.push({
            severity: "warn",
            category: "performance",
            table: tbl ? tbl.id : a.tableId,
            msg: `Redundant index '${a.name}' (${a.columns.join(", ")}) is already covered by composite index '${b.name}' (${b.columns.join(", ")}).`,
            fixSql: `DROP INDEX IF EXISTS ${a.name};`
          });
          break;
        }
      }
    }
  }

  // 9. Mixed Naming Convention Check (snake_case vs camelCase)
  if (snakeCount >= 1 && camelCount >= 1) {
    issues.push({
      severity: "warn",
      category: "anti_pattern",
      table: nonViews[0]?.id || "",
      msg: `Mixed naming convention detected: snake_case (${snakeSamples.join(", ")}) mixed with camelCase (${camelSamples.join(", ")}).`,
      fixSql: ""
    });
  }

  // 10. SECURITY DEFINER Functions without SET search_path
  for (const fn of securityModel.functions || []) {
    if (fn.securityDefiner && !fn.hasSearchPath) {
      issues.push({
        severity: "warn",
        category: "security",
        table: nonViews[0]?.id || "",
        msg: `Security risk: Function '${fn.id}()' uses SECURITY DEFINER without 'SET search_path' (recommended: public, pg_temp).`,
        fixSql: `ALTER FUNCTION ${fn.id}() SET search_path = public, pg_temp;`
      });
    }
  }

  // 11. Views without security_invoker in PostgreSQL when RLS is active
  if (dialect === "postgres" && anyRlsUsed) {
    for (const view of tables.filter((t) => t.isView)) {
      if (!view.securityInvoker) {
        issues.push({
          severity: "warn",
          category: "security",
          table: view.id,
          msg: `View '${view.id}' does not set 'security_invoker = true' (executes as owner and bypasses caller's RLS).`,
          fixSql: `ALTER VIEW ${view.id} SET (security_invoker = true);`
        });
      }
    }
  }

  // 12. Circular Foreign Key Dependencies
  const cycles = detectCircularDeps(relations);
  for (const cycle of cycles) {
    issues.push({
      severity: "warn",
      category: "schema",
      table: cycle.split(" -> ")[0],
      msg: `Circular foreign key dependency detected: ${cycle}`,
      fixSql: ""
    });
  }

  const penalty = issues.reduce((sum, i) => sum + (i.severity === "error" ? 18 : 6), 0);
  const healthScore = Math.max(0, 100 - penalty);

  return { healthScore, healthIssues: issues };
}

module.exports = { auditSchema };