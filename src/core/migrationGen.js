function safeName(str) {
  return String(str || "item").replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();
}

function findTable(schema, tableId) {
  const list = (schema?.tables || []).filter((t) => !t.isView);
  return list.find((t) => t.id === tableId) || list[0] || null;
}

function defaultLiteralForType(sqlType) {
  const t = String(sqlType || "").toUpperCase();
  if (/INT|SERIAL|NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL|NUMBER/.test(t)) return "0";
  if (/BOOL|BIT/.test(t)) return "FALSE";
  if (/UUID/.test(t)) return "'00000000-0000-4000-8000-000000000000'";
  if (/TIMESTAMP|DATE/.test(t)) return "NOW()";
  if (/JSON/.test(t)) return "'{}'::jsonb";
  return "'unknown'";
}

// --- 24A. Phased NOT NULL Conversion (Zero-Downtime 3-Step + Rollback) ---
function generatePhasedNotNull(schema, opts = {}) {
  const tbl = findTable(schema, opts.tableId);
  if (!tbl) return { error: "No table available for NOT NULL migration." };

  const col = tbl.columns.find((c) => c.name === opts.columnName) || tbl.columns[0];
  if (!col) return { error: `No column found on '${tbl.id}'.` };

  const dialect = schema.dialect || "postgres";
  const defExpr = (opts.defaultValue || "").trim() || defaultLiteralForType(col.type);
  const chkName = `chk_${safeName(tbl.name)}_${safeName(col.name)}_not_null`;

  if (dialect === "postgres") {
    const code = [
      `-- Phased Zero-Downtime NOT NULL Migration (PostgreSQL)`,
      `-- Target: ${tbl.id}.${col.name} (${col.type})`,
      `-- Status: Generated, not tested — run Step 1 before Step 2 in production.`,
      ``,
      `-- STEP 1: Set DEFAULT for new writes & backfill existing NULL rows`,
      `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} SET DEFAULT ${defExpr};`,
      `UPDATE ${tbl.id} SET ${col.name} = ${defExpr} WHERE ${col.name} IS NULL;`,
      ``,
      `-- STEP 2: Add NOT VALID CHECK constraint (brief metadata lock only; blocks future NULLs)`,
      `ALTER TABLE ${tbl.id}`,
      `    ADD CONSTRAINT ${chkName} CHECK (${col.name} IS NOT NULL) NOT VALID;`,
      ``,
      `-- STEP 3: Validate existing rows concurrently (SHARE UPDATE EXCLUSIVE lock — reads/writes stay online)`,
      `ALTER TABLE ${tbl.id} VALIDATE CONSTRAINT ${chkName};`,
      ``,
      `-- STEP 4: Promote to native NOT NULL (PG 12+ skips full table scan because CHECK is already valid)`,
      `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} SET NOT NULL;`,
      `ALTER TABLE ${tbl.id} DROP CONSTRAINT ${chkName};`
    ].join("\n");

    const rollback = [
      `-- Rollback: Phased NOT NULL on ${tbl.id}.${col.name}`,
      `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} DROP NOT NULL;`,
      `ALTER TABLE ${tbl.id} DROP CONSTRAINT IF EXISTS ${chkName};`,
      `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} DROP DEFAULT;`
    ].join("\n");

    return {
      code,
      rollback,
      notes: [
        "Safe on large PostgreSQL 12+ tables: avoids long ACCESS EXCLUSIVE table scans.",
        "If table has millions of rows, run the Step 1 UPDATE using the Batched Backfill generator first."
      ]
    };
  }

  if (dialect === "mysql" || dialect === "mariadb") {
    const code = [
      `-- Phased NOT NULL Migration (${schema.dialectLabel})`,
      `-- STEP 1: Backfill NULL rows before tightening constraint`,
      `UPDATE ${tbl.id} SET ${col.name} = ${defExpr} WHERE ${col.name} IS NULL;`,
      ``,
      `-- STEP 2: Modify column to NOT NULL (uses ALGORITHM=INPLACE when supported)`,
      `ALTER TABLE ${tbl.id}`,
      `    MODIFY COLUMN ${col.name} ${col.type} NOT NULL DEFAULT ${defExpr},`,
      `    ALGORITHM=INPLACE, LOCK=NONE;`
    ].join("\n");
    const rollback = `ALTER TABLE ${tbl.id} MODIFY COLUMN ${col.name} ${col.type} NULL;`;
    return {
      code,
      rollback,
      notes: ["MySQL requires repeating the full column type on MODIFY COLUMN.", "If ALGORITHM=INPLACE fails on older versions, test in staging first."]
    };
  }

  if (dialect === "tsql") {
    const code = [
      `-- Phased NOT NULL Migration (SQL Server T-SQL)`,
      `UPDATE ${tbl.id} SET ${col.name} = ${defExpr} WHERE ${col.name} IS NULL;`,
      `ALTER TABLE ${tbl.id} WITH NOCHECK ADD CONSTRAINT ${chkName} CHECK (${col.name} IS NOT NULL);`,
      `ALTER TABLE ${tbl.id} WITH CHECK CHECK CONSTRAINT ${chkName};`,
      `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} ${col.type} NOT NULL;`,
      `ALTER TABLE ${tbl.id} DROP CONSTRAINT ${chkName};`
    ].join("\n");
    const rollback = `ALTER TABLE ${tbl.id} ALTER COLUMN ${col.name} ${col.type} NULL;`;
    return { code, rollback, notes: ["SQL Server validates WITH NOCHECK constraints separately before enforcing NOT NULL."] };
  }

  const code = [
    `-- Phased NOT NULL Migration (${schema.dialectLabel})`,
    `UPDATE ${tbl.id} SET ${col.name} = ${defExpr} WHERE ${col.name} IS NULL;`,
    `-- Note: ${schema.dialectLabel} may require table rebuild to enforce NOT NULL on existing columns.`
  ].join("\n");
  return { code, rollback: `-- Restore nullable column definition for ${tbl.id}.${col.name}.`, notes: ["Review dialect rebuild requirements before executing."] };
}

// --- 24B. Safe ENUM Modification (Add / Rename / Remove) ---
function generateSafeEnumMigration(schema, opts = {}) {
  const dialect = schema.dialect || "postgres";
  const action = (opts.action || "add").toLowerCase();
  const enumObj = (schema.enums || []).find((e) => e.name === opts.enumName) || schema.enums?.[0] || null;
  const enumName = (opts.enumName || enumObj?.name || "order_status").trim();
  const existingValues = enumObj?.values || ["pending", "paid", "shipped"];
  const newVal = (opts.newValue || "refunded").trim().replace(/'/g, "");
  const oldVal = (opts.oldValue || existingValues[existingValues.length - 1] || "cancelled").trim().replace(/'/g, "");

  // Find columns using this enum
  const usingCols = [];
  (schema.tables || []).forEach((t) => {
    t.columns.forEach((c) => {
      if (c.type.toLowerCase() === enumName.toLowerCase()) usingCols.push({ tableId: t.id, col: c.name });
    });
  });

  if (dialect === "postgres") {
    if (action === "add") {
      const code = [
        `-- Safe PostgreSQL ENUM Value Addition`,
        `-- Note: Must be committed before newly added value is referenced in the same session.`,
        `ALTER TYPE ${enumName} ADD VALUE IF NOT EXISTS '${newVal}';`
      ].join("\n");
      const rollback = [
        `-- Rollback Note: PostgreSQL does NOT support ALTER TYPE ... DROP VALUE directly.`,
        `-- To remove '${newVal}', use the "Remove Value (Swap Type)" mode after ensuring 0 rows use it.`
      ].join("\n");
      return {
        code,
        rollback,
        notes: ["Adding a value at the end of a Postgres ENUM is a fast catalog-only change (no table rewrite)."]
      };
    }

    if (action === "rename") {
      const code = [
        `-- Safe PostgreSQL ENUM Value Rename (PostgreSQL 10+)`,
        `ALTER TYPE ${enumName} RENAME VALUE '${oldVal}' TO '${newVal}';`
      ].join("\n");
      const rollback = `ALTER TYPE ${enumName} RENAME VALUE '${newVal}' TO '${oldVal}';`;
      return {
        code,
        rollback,
        notes: ["Catalog-only rename (zero table rewrite). Update application code & database.types.ts in sync."]
      };
    }

    // Safe remove via type swap
    const nextValues = existingValues.filter((v) => v !== oldVal);
    if (!nextValues.length) nextValues.push("active");
    const fallbackVal = nextValues[0];
    const tmpType = `${enumName}_v2`;

    const swapLines = usingCols.length
      ? usingCols.flatMap((u) => [
          `UPDATE ${u.tableId} SET ${u.col} = '${fallbackVal}' WHERE ${u.col} = '${oldVal}';`,
          `ALTER TABLE ${u.tableId} ALTER COLUMN ${u.col} TYPE ${tmpType} USING ${u.col}::text::${tmpType};`
        ])
      : [`-- ALTER TABLE <target_table> ALTER COLUMN <col> TYPE ${tmpType} USING <col>::text::${tmpType};`];

    const code = [
      `-- Safe PostgreSQL ENUM Value Removal (Type-Swap Pattern)`,
      `BEGIN;`,
      `CREATE TYPE ${tmpType} AS ENUM (${nextValues.map((v) => `'${v}'`).join(", ")});`,
      ...swapLines,
      `DROP TYPE ${enumName};`,
      `ALTER TYPE ${tmpType} RENAME TO ${enumName};`,
      `COMMIT;`
    ].join("\n");

    const rollback = [
      `-- Rollback: Re-add removed ENUM value '${oldVal}'`,
      `ALTER TYPE ${enumName} ADD VALUE IF NOT EXISTS '${oldVal}';`
    ].join("\n");

    return {
      code,
      rollback,
      notes: [
        `Detected ${usingCols.length} column(s) referencing '${enumName}'.`,
        "Type swap acquires an ACCESS EXCLUSIVE lock while rewriting dependent columns—schedule during low traffic."
      ]
    };
  }

  // Non-Postgres fallback (MySQL ENUM or CHECK-based enum)
  const target = usingCols[0] || { tableId: schema.tables?.[0]?.id || "orders", col: "status" };
  const merged = Array.from(new Set([...existingValues, newVal]));
  const code =
    dialect === "mysql" || dialect === "mariadb"
      ? [
          `-- Safe MySQL ENUM Modification (append new value at the END to avoid table rebuild)`,
          `ALTER TABLE ${target.tableId}`,
          `    MODIFY COLUMN ${target.col} ENUM(${merged.map((v) => `'${v}'`).join(", ")}) NOT NULL;`
        ].join("\n")
      : [
          `-- Dialect-Safe Status Constraint Update (${schema.dialectLabel})`,
          `-- Allowed values: ${merged.map((v) => `'${v}'`).join(", ")}`,
          `ALTER TABLE ${target.tableId} ADD CONSTRAINT chk_${safeName(target.col)}_values CHECK (${target.col} IN (${merged.map((v) => `'${v}'`).join(", ")}));`
        ].join("\n");

  return {
    code,
    rollback: `-- Restore previous ENUM / CHECK values: ${existingValues.map((v) => `'${v}'`).join(", ")}`,
    notes: ["Appending to the end of a MySQL ENUM avoids a full table copy when storage size stays <= 255 members."]
  };
}

// --- 24C. Staged Constraint Validation & Reviewed Rollback SQL ---
function generateStagedConstraint(schema, opts = {}) {
  const tbl = findTable(schema, opts.tableId);
  if (!tbl) return { error: "No table available for staged constraint." };

  const kind = (opts.kind || "fk").toLowerCase();
  const col = tbl.columns.find((c) => c.name === opts.columnName) || tbl.columns.find((c) => c.fk) || tbl.columns[0];
  const dialect = schema.dialect || "postgres";

  if (kind === "unique") {
    const idxName = `uidx_${safeName(tbl.name)}_${safeName(col.name)}`;
    const conName = `uq_${safeName(tbl.name)}_${safeName(col.name)}`;
    const code =
      dialect === "postgres"
        ? [
            `-- Staged Zero-Downtime UNIQUE Constraint (PostgreSQL)`,
            `-- STEP 1: Verify no duplicate values exist`,
            `SELECT ${col.name}, COUNT(*) FROM ${tbl.id} GROUP BY ${col.name} HAVING COUNT(*) > 1;`,
            ``,
            `-- STEP 2: Build unique index concurrently (must run outside transaction block)`,
            `CREATE UNIQUE INDEX CONCURRENTLY ${idxName} ON ${tbl.id} (${col.name});`,
            ``,
            `-- STEP 3: Attach index as UNIQUE constraint (instant metadata swap)`,
            `ALTER TABLE ${tbl.id} ADD CONSTRAINT ${conName} UNIQUE USING INDEX ${idxName};`
          ].join("\n")
        : [
            `-- Staged UNIQUE Constraint (${schema.dialectLabel})`,
            `SELECT ${col.name}, COUNT(*) FROM ${tbl.id} GROUP BY ${col.name} HAVING COUNT(*) > 1;`,
            `CREATE UNIQUE INDEX ${idxName} ON ${tbl.id} (${col.name});`
          ].join("\n");

    const rollback =
      dialect === "postgres"
        ? `ALTER TABLE ${tbl.id} DROP CONSTRAINT IF EXISTS ${conName};\nDROP INDEX CONCURRENTLY IF EXISTS ${idxName};`
        : `DROP INDEX ${idxName};`;

    return { code, rollback, notes: ["CREATE UNIQUE INDEX CONCURRENTLY keeps reads and writes unblocked during index build."] };
  }

  if (kind === "check") {
    const expr = (opts.checkExpr || `${col.name} IS NOT NULL`).trim();
    const conName = `chk_${safeName(tbl.name)}_${safeName(col.name)}`;
    const code =
      dialect === "postgres"
        ? [
            `-- Staged Zero-Downtime CHECK Constraint (PostgreSQL)`,
            `-- STEP 1: Find any existing violating rows`,
            `SELECT * FROM ${tbl.id} WHERE NOT (${expr}) LIMIT 20;`,
            ``,
            `-- STEP 2: Enforce for new writes immediately without scanning existing rows`,
            `ALTER TABLE ${tbl.id} ADD CONSTRAINT ${conName} CHECK (${expr}) NOT VALID;`,
            ``,
            `-- STEP 3: Validate existing rows with low-impact lock`,
            `ALTER TABLE ${tbl.id} VALIDATE CONSTRAINT ${conName};`
          ].join("\n")
        : `ALTER TABLE ${tbl.id} ADD CONSTRAINT ${conName} CHECK (${expr});`;

    const rollback = `ALTER TABLE ${tbl.id} DROP CONSTRAINT IF EXISTS ${conName};`;
    return { code, rollback, notes: ["Separating ADD NOT VALID from VALIDATE prevents blocking writes while scanning large tables."] };
  }

  // Default: staged FK validation
  const refTable = opts.refTable || schema.tables.find((t) => !t.isView && t.id !== tbl.id)?.id || "parent_table";
  const refCol = opts.refCol || "id";
  const conName = `fk_${safeName(tbl.name)}_${safeName(col.name)}`;
  const idxName = `idx_${safeName(tbl.name)}_${safeName(col.name)}`;

  const code =
    dialect === "postgres"
      ? [
          `-- Staged Zero-Downtime Foreign Key Migration (PostgreSQL)`,
          `-- STEP 1: Check for orphan rows that would break FK validation`,
          `SELECT c.${col.name} FROM ${tbl.id} c LEFT JOIN ${refTable} p ON p.${refCol} = c.${col.name} WHERE c.${col.name} IS NOT NULL AND p.${refCol} IS NULL LIMIT 20;`,
          ``,
          `-- STEP 2: Index the FK column concurrently first`,
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${tbl.id} (${col.name});`,
          ``,
          `-- STEP 3: Add FK as NOT VALID (fast metadata lock; blocks new orphan writes)`,
          `ALTER TABLE ${tbl.id}`,
          `    ADD CONSTRAINT ${conName} FOREIGN KEY (${col.name}) REFERENCES ${refTable}(${refCol}) NOT VALID;`,
          ``,
          `-- STEP 4: Validate existing rows without blocking reads/writes`,
          `ALTER TABLE ${tbl.id} VALIDATE CONSTRAINT ${conName};`
        ].join("\n")
      : [
          `-- Staged Foreign Key Migration (${schema.dialectLabel})`,
          `CREATE INDEX ${idxName} ON ${tbl.id} (${col.name});`,
          `ALTER TABLE ${tbl.id} ADD CONSTRAINT ${conName} FOREIGN KEY (${col.name}) REFERENCES ${refTable}(${refCol});`
        ].join("\n");

  const rollback = [
    `-- Reviewed Rollback: Remove staged Foreign Key`,
    `ALTER TABLE ${tbl.id} DROP CONSTRAINT IF EXISTS ${conName};`,
    dialect === "postgres" ? `DROP INDEX CONCURRENTLY IF EXISTS ${idxName};` : `DROP INDEX ${idxName};`
  ].join("\n");

  return {
    code,
    rollback,
    notes: [
      "Always verify 0 orphan rows in Step 1 before running Step 4 VALIDATE CONSTRAINT.",
      "Pre-creating the FK index prevents slow parent DELETE scans."
    ]
  };
}

// --- 25A. Resumable Keyset-Paginated Batched Backfill SQL ---
function generateBatchedBackfill(schema, opts = {}) {
  const tbl = findTable(schema, opts.tableId);
  if (!tbl) return { error: "No table available for batched backfill." };

  const col = tbl.columns.find((c) => c.name === opts.columnName) || tbl.columns.find((c) => !c.pk) || tbl.columns[0];
  const pkCol = tbl.columns.find((c) => c.pk) || tbl.columns[0];
  const batchSize = Math.min(50000, Math.max(100, Number(opts.batchSize) || 1000));
  const valueExpr = (opts.valueExpr || "").trim() || defaultLiteralForType(col.type);
  const dialect = schema.dialect || "postgres";

  if (dialect === "postgres") {
    const code = [
      `-- Lock-Safe, Resumable Keyset-Paginated Backfill (PostgreSQL)`,
      `-- Table: ${tbl.id} | Keyset PK: ${pkCol.name} | Target Column: ${col.name}`,
      `-- Re-run safely if interrupted: only touches rows where ${col.name} IS NULL.`,
      ``,
      `DO $$`,
      `DECLARE`,
      `    v_batch_size CONSTANT INT := ${batchSize};`,
      `    v_rows_updated INT := 0;`,
      `    v_total_updated BIGINT := 0;`,
      `BEGIN`,
      `    SET LOCAL lock_timeout = '2s';`,
      `    LOOP`,
      `        WITH batch AS (`,
      `            SELECT ${pkCol.name}`,
      `            FROM ${tbl.id}`,
      `            WHERE ${col.name} IS NULL`,
      `            ORDER BY ${pkCol.name}`,
      `            LIMIT v_batch_size`,
      `            FOR UPDATE SKIP LOCKED`,
      `        )`,
      `        UPDATE ${tbl.id} t`,
      `        SET ${col.name} = ${valueExpr}`,
      `        FROM batch`,
      `        WHERE t.${pkCol.name} = batch.${pkCol.name};`,
      ``,
      `        GET DIAGNOSTICS v_rows_updated = ROW_COUNT;`,
      `        v_total_updated := v_total_updated + v_rows_updated;`,
      `        EXIT WHEN v_rows_updated = 0;`,
      ``,
      `        RAISE NOTICE 'Backfilled % rows so far on ${tbl.id}...', v_total_updated;`,
      `        PERFORM pg_sleep(0.05); -- Yield I/O & autovacuum between batches`,
      `    END LOOP;`,
      `END $$;`
    ].join("\n");

    return {
      code,
      notes: [
        "Uses FOR UPDATE SKIP LOCKED + lock_timeout = '2s' to avoid blocking live traffic.",
        "For tables >10M rows, invoke single-batch CTEs from an external worker so each batch commits separately."
      ]
    };
  }

  if (dialect === "mysql" || dialect === "mariadb") {
    const code = [
      `-- Resumable Batched Backfill (${schema.dialectLabel})`,
      `-- Run repeatedly in your migration script until ROW_COUNT() = 0:`,
      `UPDATE ${tbl.id}`,
      `SET ${col.name} = ${valueExpr}`,
      `WHERE ${col.name} IS NULL`,
      `ORDER BY ${pkCol.name}`,
      `LIMIT ${batchSize};`
    ].join("\n");
    return { code, notes: ["Commit after each batch of " + batchSize + " rows to prevent undo log bloat."] };
  }

  const code = [
    `-- Resumable Batched Backfill (${schema.dialectLabel})`,
    `UPDATE ${tbl.id}`,
    `SET ${col.name} = ${valueExpr}`,
    `WHERE ${pkCol.name} IN (`,
    `    SELECT ${pkCol.name} FROM ${tbl.id} WHERE ${col.name} IS NULL ORDER BY ${pkCol.name} LIMIT ${batchSize}`,
    `);`
  ].join("\n");
  return { code, notes: ["Repeat until 0 rows are affected."] };
}

// --- 25B. Supabase / PostgREST Verified API Query Examples ---
function generatePostgrestQueries(schema, opts = {}) {
  const tbl = findTable(schema, opts.tableId);
  if (!tbl) return { error: "No table available for Supabase/PostgREST examples." };

  const colNames = tbl.columns.map((c) => c.name);
  const pkCol = tbl.columns.find((c) => c.pk) || tbl.columns[0];
  const outgoing = (schema.relations || []).filter((r) => !r.broken && r.fromId === tbl.id);
  const incoming = (schema.relations || []).filter((r) => !r.broken && r.toId === tbl.id && r.fromId !== tbl.id);

  const selectParts = [...colNames];
  const tblById = new Map((schema.tables || []).map((t) => [t.id, t]));

  outgoing.forEach((r) => {
    const pTbl = tblById.get(r.toId);
    if (pTbl) {
      const pCols = pTbl.columns.slice(0, 4).map((c) => c.name).join(", ");
      selectParts.push(`${pTbl.name} (${pCols})`);
    }
  });

  incoming.slice(0, 3).forEach((r) => {
    const cTbl = tblById.get(r.fromId);
    if (cTbl) {
      const cCols = cTbl.columns.slice(0, 4).map((c) => c.name).join(", ");
      selectParts.push(`${cTbl.name} (${cCols})`);
    }
  });

  const nestedSelect = selectParts.join(",\n    ");
  const schemaCall = tbl.schema && tbl.schema !== "public" ? `.schema('${tbl.schema}')` : "";
  const insertPayload = tbl.columns
    .filter((c) => !(c.pk && /SERIAL|IDENTITY/i.test(c.type)))
    .map((c) => `    ${c.name}: ${defaultLiteralForType(c.type).replace(/::\w+/g, "").replace("NOW()", "new Date().toISOString()")},`)
    .join("\n");

  const encodedSelect = encodeURIComponent(selectParts.join(","));

  const code = [
    `// Verified Supabase / PostgREST Queries for '${tbl.id}'`,
    `// Generated strictly from parsed columns & foreign keys (RLS: ${tbl.rlsEnabled ? `ON, ${tbl.policyCount} policies` : "OFF"})`,
    ``,
    `// 1. Nested Relation SELECT (explicit verified columns)`,
    `const { data, error } = await supabase${schemaCall}`,
    `  .from('${tbl.name}')`,
    `  .select(\``,
    `    ${nestedSelect}`,
    `  \`)`,
    `  .order('${pkCol.name}', { ascending: false })`,
    `  .limit(25);`,
    ``,
    `// 2. Single Record Lookup by Primary Key`,
    `const { data: item, error: itemErr } = await supabase${schemaCall}`,
    `  .from('${tbl.name}')`,
    `  .select('${colNames.join(", ")}')`,
    `  .eq('${pkCol.name}', targetId)`,
    `  .single();`,
    ``,
    `// 3. Verified INSERT`,
    `const { data: created, error: insertErr } = await supabase${schemaCall}`,
    `  .from('${tbl.name}')`,
    `  .insert({`,
    insertPayload || `    // Add non-generated fields`,
    `  })`,
    `  .select('${colNames.join(", ")}')`,
    `  .single();`,
    ``,
    `// 4. Raw PostgREST HTTP Endpoint`,
    `// GET /rest/v1/${tbl.name}?select=${encodedSelect}&limit=25`
  ].join("\n");

  return {
    code,
    notes: [
      `Included ${outgoing.length} parent embed(s) and ${Math.min(3, incoming.length)} child embed(s) from verified FKs.`,
      tbl.rlsEnabled
        ? `RLS is enabled (${tbl.policyCount} policy/policies) — ensure JWT matches USING/WITH CHECK.`
        : `Warning: RLS is OFF on '${tbl.id}'. Verify grants before exposing via PostgREST.`
    ]
  };
}

// --- 25C. Constraint & Authorization Test Generator (pgTAP & Standalone SQL) ---
function generateSchemaTests(schema, opts = {}) {
  const tbl = findTable(schema, opts.tableId);
  if (!tbl) return { error: "No table available for test generation." };

  const framework = (opts.framework || "pgtap").toLowerCase();
  const schemaName = tbl.schema || "public";
  const pks = tbl.columns.filter((c) => c.pk);
  const fks = (schema.relations || []).filter((r) => !r.broken && r.fromId === tbl.id);
  const notNullCols = tbl.columns.filter((c) => c.notNull && !c.pk);
  const uniqueCols = tbl.columns.filter((c) => c.unique && !c.pk);
  const sm = schema.securityModel || {};
  const tblPolicies = (sm.policies || []).filter(
    (p) => p.tableKey === tbl.id.toLowerCase() || p.tableKey === tbl.name.toLowerCase()
  );

  if (framework === "pgtap") {
    const assertions = [];
    assertions.push(`SELECT has_table('${schemaName}', '${tbl.name}', 'Table ${tbl.id} exists');`);

    if (pks.length === 1) {
      assertions.push(`SELECT col_is_pk('${schemaName}', '${tbl.name}', '${pks[0].name}', '${tbl.id}.${pks[0].name} is primary key');`);
    } else if (pks.length > 1) {
      const pkArr = `ARRAY[${pks.map((c) => `'${c.name}'`).join(", ")}]`;
      assertions.push(`SELECT col_is_pk('${schemaName}', '${tbl.name}', ${pkArr}, '${tbl.id} composite primary key matches');`);
    }

    notNullCols.forEach((c) => {
      assertions.push(`SELECT col_not_null('${schemaName}', '${tbl.name}', '${c.name}', '${tbl.id}.${c.name} is NOT NULL');`);
    });

    uniqueCols.forEach((c) => {
      assertions.push(`SELECT col_is_unique('${schemaName}', '${tbl.name}', '${c.name}', '${tbl.id}.${c.name} is UNIQUE');`);
    });

    fks.forEach((r) => {
      const refParts = r.toId.includes(".") ? r.toId.split(".") : [schemaName, r.toId];
      assertions.push(
        `SELECT fk_ok('${schemaName}', '${tbl.name}', '${r.fromCol}', '${refParts[0]}', '${refParts[1]}', '${r.toCol}', 'FK ${tbl.id}.${r.fromCol} -> ${r.toId}.${r.toCol}');`
      );
    });

    if (tbl.rlsEnabled) {
      assertions.push(
        `SELECT ok((SELECT relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${schemaName}' AND c.relname = '${tbl.name}'), 'RLS is enabled on ${tbl.id}');`
      );
    }

    if (tblPolicies.length) {
      const polArr = `ARRAY[${tblPolicies.map((p) => `'${p.name.replace(/'/g, "''")}'`).join(", ")}]`;
      assertions.push(`SELECT policies_are('${schemaName}', '${tbl.name}', ${polArr}, 'Expected RLS policies exist on ${tbl.id}');`);
    }

    const code = [
      `-- pgTAP Schema, Constraint & Authorization Tests for '${tbl.id}'`,
      `-- Run via: supabase test db  OR  pg_prove tests/${safeName(tbl.name)}_test.sql`,
      `BEGIN;`,
      `SELECT plan(${assertions.length});`,
      ``,
      ...assertions,
      ``,
      `SELECT * FROM finish();`,
      `ROLLBACK;`
    ].join("\n");

    return {
      code,
      assertionCount: assertions.length,
      notes: [`Generated ${assertions.length} exact pgTAP assertions wrapped in BEGIN/ROLLBACK (zero side effects).`]
    };
  }

  // Standalone Transactional SQL Test Script (zero extensions required)
  const checks = [
    `    -- 1. Verify table exists`,
    `    IF to_regclass('${schemaName}.${tbl.name}') IS NULL THEN`,
    `        RAISE EXCEPTION 'Missing table ${schemaName}.${tbl.name}';`,
    `    END IF;`
  ];

  if (tbl.rlsEnabled) {
    checks.push(
      ``,
      `    -- 2. Verify Row-Level Security is enabled`,
      `    IF NOT EXISTS (`,
      `        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`,
      `        WHERE n.nspname = '${schemaName}' AND c.relname = '${tbl.name}' AND c.relrowsecurity = true`,
      `    ) THEN`,
      `        RAISE EXCEPTION 'RLS is NOT enabled on ${schemaName}.${tbl.name}';`,
      `    END IF;`
    );
  }

  const checkCols = tbl.columns.filter((c) => c.checkExpr);
  if (checkCols.length) {
    checks.push(
      ``,
      `    -- 3. Documented CHECK rules to validate with negative-case INSERTs:`,
      ...checkCols.map((c) => `    --    ${tbl.id}.${c.name}: CHECK (${c.checkExpr})`)
    );
  }

  const code = [
    `-- Standalone Transactional SQL Verification Script for '${tbl.id}'`,
    `-- Requires no pgTAP extension; always rolls back cleanly.`,
    `BEGIN;`,
    `DO $$`,
    `BEGIN`,
    ...checks,
    `    RAISE NOTICE 'PASS: All static schema & RLS assertions passed for ${schemaName}.${tbl.name}.';`,
    `END $$;`,
    ``,
    `-- Optional Authorization Smoke Test (uncomment in staging/local DB):`,
    `-- SET LOCAL ROLE authenticated;`,
    `-- SELECT COUNT(*) FROM ${schemaName}.${tbl.name};`,
    `-- RESET ROLE;`,
    `ROLLBACK;`
  ].join("\n");

  return {
    code,
    assertionCount: tbl.rlsEnabled ? 2 : 1,
    notes: ["Runs on any stock PostgreSQL / Supabase database without installing pgTAP."]
  };
}

module.exports = {
  generatePhasedNotNull,
  generateSafeEnumMigration,
  generateStagedConstraint,
  generateBatchedBackfill,
  generatePostgrestQueries,
  generateSchemaTests
};