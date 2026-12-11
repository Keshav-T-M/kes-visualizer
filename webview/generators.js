(function (global) {
  function safeIdent(id) {
    return id.replace(/[^A-Za-z0-9_.]/g, "_");
  }

  function placeholderFor(dialect, idx) {
    if (dialect === "postgres" || dialect === "duckdb") return `$${idx}`;
    if (dialect === "tsql") return `@p${idx}`;
    if (dialect === "oracle") return `:${idx}`;
    return "?";
  }

  function mapToTsType(sqlType) {
    const t = String(sqlType || "").toUpperCase();
    if (/INT|SERIAL|NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL|NUMBER|BIGINT|SMALLINT/.test(t)) return "number";
    if (/BOOL|BIT/.test(t)) return "boolean";
    if (/JSON/.test(t)) return "Record<string, unknown>";
    return "string";
  }

  function mapToPyType(sqlType) {
    const t = String(sqlType || "").toUpperCase();
    if (/INT|SERIAL|BIGINT|SMALLINT/.test(t)) return "int";
    if (/NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL|NUMBER/.test(t)) return "float";
    if (/BOOL|BIT/.test(t)) return "bool";
    if (/DATE|TIME/.test(t)) return "datetime";
    if (/JSON/.test(t)) return "dict[str, Any]";
    return "str";
  }

  function mapToZodType(sqlType) {
    const t = String(sqlType || "").toUpperCase();
    if (/INT|SERIAL|BIGINT|SMALLINT/.test(t)) return "z.number().int()";
    if (/NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL|NUMBER/.test(t)) return "z.number()";
    if (/BOOL|BIT/.test(t)) return "z.boolean()";
    if (/UUID/.test(t)) return "z.string().uuid()";
    if (/JSON/.test(t)) return "z.record(z.unknown())";
    return "z.string()";
  }

  function toPascal(name) {
    return String(name || "Model")
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
      .join("");
  }

  // --- 1. Dialect-Aware CRUD & Backend Boilerplate ---
  function generateCrudSql(table, dialect) {
    const tName = safeIdent(table.id);
    const cols = table.columns;
    const pkCol = cols.find((c) => c.pk) || cols[0];
    const insertCols = cols.filter((c) => !(c.pk && /SERIAL|IDENTITY|AUTO/i.test(c.type)));
    const updateCols = cols.filter((c) => !c.pk);

    const insNames = insertCols.map((c) => c.name).join(", ");
    const insVals = insertCols.map((_, i) => placeholderFor(dialect, i + 1)).join(", ");
    const updSet = updateCols
      .map((c, i) => `    ${c.name} = ${placeholderFor(dialect, i + 1)}`)
      .join(",\n");
    const updWhere = placeholderFor(dialect, updateCols.length + 1);
    const p1 = placeholderFor(dialect, 1);
    const p2 = placeholderFor(dialect, 2);

    const paginate =
      dialect === "tsql"
        ? `SELECT *\nFROM ${tName}\nORDER BY ${pkCol.name} DESC\nOFFSET ${p1} ROWS FETCH NEXT ${p2} ROWS ONLY;`
        : `SELECT *\nFROM ${tName}\nORDER BY ${pkCol.name} DESC\nLIMIT ${p1} OFFSET ${p2};`;

    return [
      `-- SELECT (Paginated)`,
      paginate,
      ``,
      `-- SELECT BY PRIMARY KEY`,
      `SELECT * FROM ${tName} WHERE ${pkCol.name} = ${p1};`,
      ``,
      `-- INSERT`,
      `INSERT INTO ${tName} (${insNames})`,
      `VALUES (${insVals})${dialect === "postgres" ? "\nRETURNING *" : ""};`,
      ``,
      `-- UPDATE`,
      `UPDATE ${tName}`,
      `SET\n${updSet || `    ${pkCol.name} = ${p1}`}`,
      `WHERE ${pkCol.name} = ${updWhere};`,
      ``,
      `-- DELETE`,
      `DELETE FROM ${tName} WHERE ${pkCol.name} = ${p1};`
    ].join("\n");
  }

  function generateTypeScript(table) {
    const iface = toPascal(table.name);
    const fields = table.columns
      .map((c) => `  ${c.name}${c.notNull ? "" : "?"}: ${mapToTsType(c.type)}; // ${c.type}`)
      .join("\n");
    return `export interface ${iface} {\n${fields}\n}`;
  }

  function generatePydantic(table) {
    const cls = toPascal(table.name);
    const needsDt = table.columns.some((c) => /DATE|TIME/i.test(c.type));
    const needsAny = table.columns.some((c) => /JSON/i.test(c.type));
    const imports = ["from pydantic import BaseModel"];
    if (needsDt) imports.push("from datetime import datetime");
    if (needsAny) imports.push("from typing import Any");
    const fields = table.columns
      .map((c) => {
        const py = mapToPyType(c.type);
        return `    ${c.name}: ${c.notNull ? py : `${py} | None = None`}`;
      })
      .join("\n");
    return `${imports.join("\n")}\n\nclass ${cls}(BaseModel):\n${fields}`;
  }

  function generateZod(table) {
    const cls = toPascal(table.name);
    const fields = table.columns
      .map((c) => {
        const zt = mapToZodType(c.type);
        return `  ${c.name}: ${c.notNull ? zt : `${zt}.nullable().optional()`},`;
      })
      .join("\n");
    return `import { z } from "zod";\n\nexport const ${cls}Schema = z.object({\n${fields}\n});\n\nexport type ${cls} = z.infer<typeof ${cls}Schema>;`;
  }

  // --- 2. Visual Column-Picker Multi-Table SELECT + JOIN Builder ---
  function findShortestPath(relations, start, end) {
    const adj = new Map();
    relations.forEach((rel) => {
      if (rel.broken) return;
      if (!adj.has(rel.fromId)) adj.set(rel.fromId, []);
      if (!adj.has(rel.toId)) adj.set(rel.toId, []);
      adj.get(rel.fromId).push({ next: rel.toId, leftCol: rel.fromCol, rightCol: rel.toCol });
      adj.get(rel.toId).push({ next: rel.fromId, leftCol: rel.toCol, rightCol: rel.fromCol });
    });

    const queue = [[{ table: start, edge: null }]];
    const visited = new Set([start]);
    while (queue.length) {
      const path = queue.shift();
      const last = path[path.length - 1].table;
      if (last === end) return path;
      for (const step of adj.get(last) || []) {
        if (!visited.has(step.next)) {
          visited.add(step.next);
          queue.push([...path, { table: step.next, edge: { from: last, ...step } }]);
        }
      }
    }
    return null;
  }

  function buildVisualSelectQuery(data, selectedCols, opts = {}) {
    if (!selectedCols.length) return "-- Check at least one column above to generate a query.";

    const byTable = [];
    const tableSet = new Set();
    selectedCols.forEach(({ tableId }) => {
      if (!tableSet.has(tableId)) {
        tableSet.add(tableId);
        byTable.push(tableId);
      }
    });

    const aliases = new Map();
    const usedAliases = new Set();
    const getAlias = (tblId) => {
      if (aliases.has(tblId)) return aliases.get(tblId);
      const short = tblId.split(".").pop().replace(/[^a-zA-Z0-9]/g, "");
      let base = short.slice(0, 2).toLowerCase() || "t";
      let candidate = base;
      let n = 2;
      while (usedAliases.has(candidate)) candidate = `${base}${n++}`;
      usedAliases.add(candidate);
      aliases.set(tblId, candidate);
      return candidate;
    };

    const root = byTable[0];
    const included = new Set([root]);
    const joins = [];
    const warnings = [];

    for (let i = 1; i < byTable.length; i++) {
      const target = byTable[i];
      if (included.has(target)) continue;

      let bestPath = null;
      for (const existing of included) {
        const p = findShortestPath(data.relations, existing, target);
        if (p && (!bestPath || p.length < bestPath.length)) bestPath = p;
      }

      if (!bestPath) {
        warnings.push(`-- Note: No FK path to '${target}'; using CROSS JOIN.`);
        joins.push(`CROSS JOIN ${target} AS ${getAlias(target)}`);
        included.add(target);
        continue;
      }

      for (let k = 1; k < bestPath.length; k++) {
        const step = bestPath[k];
        if (included.has(step.table)) continue;
        const aFrom = getAlias(step.edge.from);
        const aTo = getAlias(step.table);
        joins.push(
          `${opts.joinType || "INNER JOIN"} ${step.table} AS ${aTo} ON ${aFrom}.${step.edge.leftCol} = ${aTo}.${step.edge.rightCol}`
        );
        included.add(step.table);
      }
    }

    const selectLines = selectedCols.map((c) => `    ${getAlias(c.tableId)}.${c.colName}`).join(",\n");
    const lines = [
      ...warnings,
      `SELECT`,
      selectLines,
      `FROM ${root} AS ${getAlias(root)}`,
      ...joins
    ];
    if (opts.where && opts.where.trim()) lines.push(`WHERE ${opts.where.trim()}`);
    if (opts.orderBy && opts.orderBy.trim()) lines.push(`ORDER BY ${opts.orderBy.trim()}`);
    if (opts.limit && Number(opts.limit) > 0) lines.push(`LIMIT ${Number(opts.limit)}`);
    lines[lines.length - 1] += ";";

    return lines.join("\n");
  }

  // --- 3. Topological Sort (Parents First) for Seed Data & Safe Delete ---
  function topologicalSortTables(data) {
    const tables = data.tables.filter((t) => !t.isView);
    const inDeg = new Map();
    const childrenOf = new Map();

    tables.forEach((t) => {
      inDeg.set(t.id, 0);
      childrenOf.set(t.id, new Set());
    });

    data.relations.forEach((r) => {
      if (r.broken || r.fromId === r.toId) return;
      if (!inDeg.has(r.fromId) || !inDeg.has(r.toId)) return;
      if (!childrenOf.get(r.toId).has(r.fromId)) {
        childrenOf.get(r.toId).add(r.fromId);
        inDeg.set(r.fromId, inDeg.get(r.fromId) + 1);
      }
    });

    const queue = [];
    inDeg.forEach((deg, id) => {
      if (deg === 0) queue.push(id);
    });

    const orderedIds = [];
    while (queue.length) {
      const cur = queue.shift();
      orderedIds.push(cur);
      for (const child of childrenOf.get(cur) || []) {
        inDeg.set(child, inDeg.get(child) - 1);
        if (inDeg.get(child) === 0) queue.push(child);
      }
    }

    // Append any tables involved in circular FKs at the end
    tables.forEach((t) => {
      if (!orderedIds.includes(t.id)) orderedIds.push(t.id);
    });

    const byId = new Map(tables.map((t) => [t.id, t]));
    return orderedIds.map((id) => byId.get(id)).filter(Boolean);
  }

  function mockSqlValue(col, rowIdx) {
    const name = col.name.toLowerCase();
    const type = col.type.toUpperCase();

    if (col.isEnum && col.enumValues?.length) {
      return `'${col.enumValues[(rowIdx - 1) % col.enumValues.length]}'`;
    }
    if (/UUID/.test(type)) {
      return `'00000000-0000-4000-8000-00000000000${rowIdx}'`;
    }
    if (/BOOL|BIT/.test(type)) return rowIdx % 2 === 1 ? "TRUE" : "FALSE";
    if (/INT|SERIAL|BIGINT|SMALLINT/.test(type)) return String(rowIdx);
    if (/NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL|NUMBER/.test(type)) return (rowIdx * 49.99).toFixed(2);
    if (/TIMESTAMP|DATETIME/.test(type)) return `'2026-12-11 10:0${rowIdx}:00'`;
    if (/DATE/.test(type)) return `'2026-12-0${rowIdx}'`;
    if (/JSON/.test(type)) return `'{"sample": true}'`;
    if (name.includes("email")) return `'user${rowIdx}@example.com'`;
    if (name.includes("url") || name.includes("avatar")) return `'https://example.com/item-${rowIdx}'`;
    if (name.includes("sku")) return `'SKU-100${rowIdx}'`;
    if (name.includes("name") || name.includes("title")) return `'Sample ${col.name} ${rowIdx}'`;
    return `'sample_${col.name}_${rowIdx}'`;
  }

  function generateSeedSql(data, rowsPerTable = 2) {
    const ordered = topologicalSortTables(data);
    const out = [
      `-- Topological Seed Data (Parents inserted first to satisfy FK constraints)`
    ];

    ordered.forEach((tbl) => {
      const colNames = tbl.columns.map((c) => c.name).join(", ");
      const valueRows = [];
      for (let i = 1; i <= rowsPerTable; i++) {
        const vals = tbl.columns.map((c) => mockSqlValue(c, i)).join(", ");
        valueRows.push(`    (${vals})`);
      }
      out.push(``, `-- ${tbl.id}`, `INSERT INTO ${tbl.id} (${colNames})`, `VALUES`, `${valueRows.join(",\n")};`);
    });

    return out.join("\n");
  }

  function generateSafeDeleteSql(data) {
    const reversed = topologicalSortTables(data).reverse();
    const lines = [
      `-- Safe Manual Delete Order (Children deleted before Parents)`,
      `BEGIN;`
    ];
    reversed.forEach((tbl) => {
      lines.push(`DELETE FROM ${tbl.id};`);
    });
    lines.push(`COMMIT;`);
    return lines.join("\n");
  }

  // --- 4. Compact AI Coding-Agent Context Exporter ---
  function generateAiContext(data) {
    const lines = [
      `# Database Schema Context (${data.dialectLabel} | ${data.tables.length} tables)`,
      `Rules: Use ONLY the exact table and column names below. Respect PK/FK/NOT NULL constraints.`
    ];

    if (data.enums?.length) {
      lines.push(``, `## Enums`);
      data.enums.forEach((e) => lines.push(`- ${e.name}: ${e.values.join(" | ")}`));
    }

    lines.push(``, `## Tables`);
    data.tables.forEach((t) => {
      const meta = [
        t.isView ? "VIEW" : null,
        t.rlsEnabled ? `RLS:ON(${t.policyCount} policies)` : null
      ].filter(Boolean);
      const colStr = t.columns
        .map((c) => {
          const flags = [c.pk ? "PK" : "", c.fk ? "FK" : "", c.unique && !c.pk ? "UQ" : "", c.notNull ? "NN" : ""]
            .filter(Boolean)
            .join(",");
          return `${c.name}:${c.type}${flags ? `[${flags}]` : ""}`;
        })
        .join(", ");
      lines.push(`- ${t.id}${meta.length ? ` (${meta.join(" ")})` : ""}: ${colStr}`);
    });

    if (data.relations?.length) {
      lines.push(``, `## Foreign Key Relationships`);
      data.relations.forEach((r) => {
        if (!r.broken) {
          lines.push(`- ${r.fromId}.${r.fromCol} -> ${r.toId}.${r.toCol}${r.onDelete ? ` [${r.onDelete}]` : ""}`);
        }
      });
    }

    return lines.join("\n");
  }

  // --- 5. Dialect-to-Dialect SQL Converter ---
  function convertColumnType(type, target) {
    const t = String(type || "TEXT").toUpperCase();
    const notes = [];

    if (target === "postgres") {
      if (/AUTO_INCREMENT|AUTOINCREMENT/.test(t)) return { type: "SERIAL", notes };
      if (/^NVARCHAR(\(.*\))?/.test(t)) return { type: t.replace(/^NVARCHAR/, "VARCHAR"), notes };
      if (/^DATETIME/.test(t)) return { type: "TIMESTAMPTZ", notes };
      if (/^TINYINT\(1\)/.test(t)) return { type: "BOOLEAN", notes };
      return { type: t, notes };
    }
    if (target === "mysql") {
      if (/^(BIG|SMALL)?SERIAL$/.test(t)) return { type: "INT AUTO_INCREMENT", notes: ["Converted SERIAL -> INT AUTO_INCREMENT"] };
      if (/^UUID$/.test(t)) return { type: "CHAR(36)", notes: ["Converted UUID -> CHAR(36)"] };
      if (/^JSONB$/.test(t)) return { type: "JSON", notes: ["Converted JSONB -> JSON (no GIN indexing)"] };
      if (/^TIMESTAMPTZ$/.test(t)) return { type: "DATETIME", notes: ["Converted TIMESTAMPTZ -> DATETIME"] };
      if (/^TEXT$/.test(t)) return { type: "TEXT", notes };
      return { type: t, notes };
    }
    if (target === "sqlite") {
      if (/SERIAL|INT/.test(t)) return { type: "INTEGER", notes };
      if (/VARCHAR|CHAR|UUID|TEXT|TIMESTAMP|DATE|JSON/.test(t)) return { type: "TEXT", notes };
      if (/NUMERIC|DECIMAL|FLOAT|DOUBLE/.test(t)) return { type: "REAL", notes };
      if (/BOOL/.test(t)) return { type: "INTEGER", notes: ["SQLite stores booleans as INTEGER (0/1)"] };
      return { type: "TEXT", notes };
    }
    if (target === "tsql") {
      if (/^(BIG|SMALL)?SERIAL$/.test(t)) return { type: "INT IDENTITY(1,1)", notes: ["Converted SERIAL -> INT IDENTITY(1,1)"] };
      if (/^TEXT$/.test(t)) return { type: "NVARCHAR(MAX)", notes };
      if (/^VARCHAR(\(.*\))?/.test(t)) return { type: t.replace(/^VARCHAR/, "NVARCHAR"), notes };
      if (/^TIMESTAMPTZ|TIMESTAMP/.test(t)) return { type: "DATETIME2", notes };
      if (/^BOOLEAN|BOOL/.test(t)) return { type: "BIT", notes };
      if (/^UUID$/.test(t)) return { type: "UNIQUEIDENTIFIER", notes };
      if (/^JSONB?$/.test(t)) return { type: "NVARCHAR(MAX)", notes: ["Converted JSON -> NVARCHAR(MAX)"] };
      return { type: t, notes };
    }
    return { type: t, notes };
  }

  function convertSchemaToDialect(data, targetDialect) {
    const notesSet = new Set();
    const lines = [`-- @kes-dialect: ${targetDialect}`];

    if (targetDialect === "postgres" && data.enums?.length) {
      data.enums.forEach((e) => {
        lines.push(`CREATE TYPE ${e.name} AS ENUM (${e.values.map((v) => `'${v}'`).join(", ")});`);
      });
      lines.push("");
    }

    data.tables
      .filter((t) => !t.isView)
      .forEach((tbl) => {
        const tblName = targetDialect === "postgres" || targetDialect === "tsql" ? tbl.id : tbl.name;
        const colLines = tbl.columns.map((c) => {
          let conv = convertColumnType(c.type, targetDialect);
          conv.notes.forEach((n) => notesSet.add(n));

          let colType = conv.type;
          if (c.isEnum && targetDialect !== "postgres") {
            colType = "VARCHAR(64)";
            notesSet.add(`Flattened ENUM '${c.type}' -> VARCHAR(64)`);
          }

          const parts = [`    ${c.name}`, colType];
          if (c.pk) {
            if (targetDialect === "sqlite" && /INTEGER/.test(colType)) parts.push("PRIMARY KEY AUTOINCREMENT");
            else parts.push("PRIMARY KEY");
          }
          if (c.notNull && !c.pk) parts.push("NOT NULL");
          if (c.unique && !c.pk) parts.push("UNIQUE");
          return parts.join(" ");
        });

        // Table-level FKs for clean portability
        data.relations
          .filter((r) => !r.broken && r.fromId === tbl.id)
          .forEach((r) => {
            const refTbl = targetDialect === "postgres" || targetDialect === "tsql" ? r.toId : r.toId.split(".").pop();
            const onDel = r.onDelete ? ` ${r.onDelete}` : "";
            colLines.push(`    FOREIGN KEY (${r.fromCol}) REFERENCES ${refTbl}(${r.toCol})${onDel}`);
          });

        const suffix = targetDialect === "mysql" ? " ENGINE=InnoDB;" : ";";
        lines.push(`CREATE TABLE ${tblName} (\n${colLines.join(",\n")}\n)${suffix}`, "");
      });

    return {
      code: lines.join("\n").trim() + "\n",
      notes: Array.from(notesSet)
    };
  }

  // --- 6. Zero-Credential Smart DB Import Queries & JSON->KES Converter ---
  const SMART_IMPORT_QUERIES = {
    postgres: `-- Run this read-only query in Supabase SQL Editor or psql, then copy the JSON output:
SELECT json_agg(row_to_json(t)) AS kes_import FROM (
  SELECT
    c.table_schema AS schema,
    c.table_name AS table_name,
    c.column_name AS column_name,
    UPPER(c.udt_name) AS data_type,
    (c.is_nullable = 'NO') AS not_null,
    EXISTS (
      SELECT 1 FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      WHERE tc.constraint_type = 'PRIMARY KEY' AND kcu.table_schema = c.table_schema AND kcu.table_name = c.table_name AND kcu.column_name = c.column_name
    ) AS is_pk,
    EXISTS (
      SELECT 1 FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      WHERE tc.constraint_type = 'UNIQUE' AND kcu.table_schema = c.table_schema AND kcu.table_name = c.table_name AND kcu.column_name = c.column_name
    ) AS is_unique,
    fk.ref_schema, fk.ref_table, fk.ref_column, fk.delete_rule,
    pt.rowsecurity AS rls_enabled
  FROM information_schema.columns c
  LEFT JOIN pg_tables pt ON pt.schemaname = c.table_schema AND pt.tablename = c.table_name
  LEFT JOIN (
    SELECT kcu.table_schema, kcu.table_name, kcu.column_name,
           ccu.table_schema AS ref_schema, ccu.table_name AS ref_table, ccu.column_name AS ref_column,
           rc.delete_rule
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
    JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema
    JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = rc.unique_constraint_name
    WHERE tc.constraint_type = 'FOREIGN KEY'
  ) fk ON fk.table_schema = c.table_schema AND fk.table_name = c.table_name AND fk.column_name = c.column_name
  WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
  ORDER BY c.table_schema, c.table_name, c.ordinal_position
) t;`,

    mysql: `-- Run this read-only query in MySQL / MariaDB, then copy the JSON output:
SELECT JSON_ARRAYAGG(JSON_OBJECT(
  'schema', c.TABLE_SCHEMA,
  'table_name', c.TABLE_NAME,
  'column_name', c.COLUMN_NAME,
  'data_type', UPPER(c.COLUMN_TYPE),
  'not_null', (c.IS_NULLABLE = 'NO'),
  'is_pk', (c.COLUMN_KEY = 'PRI'),
  'is_unique', (c.COLUMN_KEY = 'UNI'),
  'ref_table', kcu.REFERENCED_TABLE_NAME,
  'ref_column', kcu.REFERENCED_COLUMN_NAME
)) AS kes_import
FROM information_schema.COLUMNS c
LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu
  ON c.TABLE_SCHEMA = kcu.TABLE_SCHEMA
  AND c.TABLE_NAME = kcu.TABLE_NAME
  AND c.COLUMN_NAME = kcu.COLUMN_NAME
  AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
WHERE c.TABLE_SCHEMA = DATABASE();`,

    tsql: `-- Run this read-only query in SQL Server (SSMS / Azure Data Studio), then copy the JSON output:
SELECT
  c.TABLE_SCHEMA AS [schema],
  c.TABLE_NAME AS table_name,
  c.COLUMN_NAME AS column_name,
  UPPER(c.DATA_TYPE) AS data_type,
  CASE WHEN c.IS_NULLABLE = 'NO' THEN CAST(1 AS BIT) ELSE CAST(0 AS BIT) END AS not_null,
  CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN CAST(1 AS BIT) ELSE CAST(0 AS BIT) END AS is_pk
FROM INFORMATION_SCHEMA.COLUMNS c
LEFT JOIN (
  SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
  FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
  JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME
  WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
) pk ON pk.TABLE_SCHEMA = c.TABLE_SCHEMA AND pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME
FOR JSON PATH;`,

    sqlite: `-- In SQLite, run this and paste the raw CREATE TABLE SQL directly (no JSON needed):
SELECT sql || ';' FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';`
  };

  function convertImportToKes(rawInput, dialect) {
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) throw new Error("Paste your query output first.");

    // Allow raw SQL paste (great for SQLite or pg_dump snippets)
    if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
      if (/CREATE\s+TABLE/i.test(trimmed)) {
        return `-- @kes-dialect: ${dialect}\n${trimmed}\n`;
      }
      throw new Error("Input must be JSON output from the Smart Import query or valid CREATE TABLE SQL.");
    }

    let parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      // Unwrap [{ kes_import: [...] }] or { kes_import: [...] }
      if (Array.isArray(parsed.kes_import)) parsed = parsed.kes_import;
      else if (typeof parsed.kes_import === "string") parsed = JSON.parse(parsed.kes_import);
      else throw new Error("Expected a JSON array of column objects.");
    }
    if (parsed.length === 1 && parsed[0]?.kes_import) {
      parsed = typeof parsed[0].kes_import === "string" ? JSON.parse(parsed[0].kes_import) : parsed[0].kes_import;
    }

    const tables = new Map();
    const rlsSet = new Set();

    for (const row of parsed) {
      const schema = row.schema || "";
      const tName = row.table_name || row.table;
      const cName = row.column_name || row.column;
      if (!tName || !cName) continue;

      const fullTable = dialect === "postgres" && schema && schema !== "public" ? `${schema}.${tName}` : tName;
      if (!tables.has(fullTable)) tables.set(fullTable, { cols: [], fks: [] });
      if (row.rls_enabled) rlsSet.add(fullTable);

      const t = tables.get(fullTable);
      if (!t.cols.some((c) => c.name === cName)) {
        t.cols.push({
          name: cName,
          type: String(row.data_type || "TEXT").toUpperCase(),
          pk: Boolean(row.is_pk),
          notNull: Boolean(row.not_null),
          unique: Boolean(row.is_unique)
        });
      }

      if (row.ref_table) {
        const refFull =
          dialect === "postgres" && row.ref_schema && row.ref_schema !== "public"
            ? `${row.ref_schema}.${row.ref_table}`
            : row.ref_table;
        const delRule =
          row.delete_rule && row.delete_rule !== "NO ACTION"
            ? ` ON DELETE ${String(row.delete_rule).toUpperCase()}`
            : "";
        const fkSig = `${cName}->${refFull}.${row.ref_column || "id"}`;
        if (!t.fks.some((f) => f.sig === fkSig)) {
          t.fks.push({
            sig: fkSig,
            sql: `    FOREIGN KEY (${cName}) REFERENCES ${refFull}(${row.ref_column || "id"})${delRule}`
          });
        }
      }
    }

    if (!tables.size) throw new Error("No tables could be extracted from the pasted JSON.");

    const lines = [`-- @kes-dialect: ${dialect}`];
    tables.forEach((t, fullTable) => {
      const body = t.cols.map((c) => {
        const parts = [`    ${c.name}`, c.type];
        if (c.pk) parts.push("PRIMARY KEY");
        if (c.notNull && !c.pk) parts.push("NOT NULL");
        if (c.unique && !c.pk) parts.push("UNIQUE");
        return parts.join(" ");
      });
      t.fks.forEach((f) => body.push(f.sql));
      lines.push(`CREATE TABLE ${fullTable} (\n${body.join(",\n")}\n);`, "");
    });

    rlsSet.forEach((fullTable) => {
      lines.push(`ALTER TABLE ${fullTable} ENABLE ROW LEVEL SECURITY;`);
    });

    return lines.join("\n").trim() + "\n";
  }

  // --- 7. Quick Visual Add Table DDL ---
  function buildNewTableSnippet(dialect, tableName, schema, columns) {
    const cleanName = tableName.trim();
    const fullName = schema && schema.trim() ? `${schema.trim()}.${cleanName}` : cleanName;

    if (dialect === "prisma") {
      const fields = columns.map((c) => `  ${c.name} ${c.type}${c.notNull ? "" : "?"}${c.pk ? " @id" : ""}`);
      return `model ${toPascal(cleanName)} {\n${fields.join("\n")}\n}`;
    }
    if (dialect === "drizzle") {
      const fields = columns.map(
        (c) => `  ${c.name}: text('${c.name}')${c.pk ? ".primaryKey()" : ""}${c.notNull && !c.pk ? ".notNull()" : ""},`
      );
      return `export const ${cleanName} = pgTable('${cleanName}', {\n${fields.join("\n")}\n});`;
    }
    if (dialect === "sqlalchemy") {
      const fields = columns.map(
        (c) => `    ${c.name} = Column(String(255)${c.pk ? ", primary_key=True" : ""}${c.notNull ? ", nullable=False" : ""})`
      );
      return `class ${toPascal(cleanName)}(Base):\n    __tablename__ = "${cleanName}"\n${fields.join("\n")}`;
    }

    const colLines = columns.map((c) => {
      const parts = [`    ${c.name}`, c.type.toUpperCase()];
      if (c.pk) parts.push("PRIMARY KEY");
      if (c.notNull && !c.pk) parts.push("NOT NULL");
      if (c.unique && !c.pk) parts.push("UNIQUE");
      return parts.join(" ");
    });
    const suffix = dialect === "mysql" ? " ENGINE=InnoDB;" : ";";
    return `CREATE TABLE ${fullName} (\n${colLines.join(",\n")}\n)${suffix}`;
  }

  global.KesGenerators = {
    generateCrudSql,
    generateTypeScript,
    generatePydantic,
    generateZod,
    findShortestPath,
    buildVisualSelectQuery,
    generateSeedSql,
    generateSafeDeleteSql,
    generateAiContext,
    convertSchemaToDialect,
    SMART_IMPORT_QUERIES,
    convertImportToKes,
    buildNewTableSnippet
  };
})(window);