const { makeTableId } = require("./sqlParser");

function findMatchingDelimiter(str, openIdx, openCh, closeCh) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (!inDouble && ch === "'" && str[i - 1] !== "\\") inSingle = !inSingle;
    else if (!inSingle && ch === '"' && str[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function extractNamedBlock(str, propName, openCh = "{", closeCh = "}") {
  const re = new RegExp(`(?:^|[\\s,{;])${propName}\\s*:\\s*\\${openCh}`);
  const m = re.exec(str);
  if (!m) return null;
  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingDelimiter(str, openIdx, openCh, closeCh);
  if (closeIdx === -1) return null;
  return {
    content: str.slice(openIdx + 1, closeIdx),
    start: m.index,
    end: closeIdx
  };
}

function iterateTopLevelBlocks(blockStr) {
  const results = [];
  let i = 0;
  while (i < blockStr.length) {
    while (i < blockStr.length && /[\s,;]/.test(blockStr[i])) i++;
    if (i >= blockStr.length) break;

    // Skip single-line comments
    if (blockStr[i] === "/" && blockStr[i + 1] === "/") {
      while (i < blockStr.length && blockStr[i] !== "\n") i++;
      continue;
    }

    const head = blockStr.slice(i).match(/^("[^"]+"|'[^']+'|[A-Za-z_][A-Za-z0-9_$]*)\s*:\s*\{/);
    if (!head) {
      i++;
      continue;
    }
    const name = head[1].replace(/^["']|["']$/g, "");
    const openIdx = i + head[0].length - 1;
    const closeIdx = findMatchingDelimiter(blockStr, openIdx, "{", "}");
    if (closeIdx === -1) break;

    results.push({ name, content: blockStr.slice(openIdx + 1, closeIdx) });
    i = closeIdx + 1;
  }
  return results;
}

function mapTsToSqlType(tsType, enumSet) {
  const clean = String(tsType || "").trim();
  const enumRef = clean.match(/Enums["']?\]?\s*\[\s*["']([^"']+)["']\s*\]/);
  if (enumRef) return enumRef[1].toUpperCase();
  if (enumSet.has(clean.toLowerCase())) return clean.toUpperCase();
  if (/^number$/i.test(clean)) return "NUMERIC";
  if (/^boolean$/i.test(clean)) return "BOOLEAN";
  if (/^Json$/i.test(clean)) return "JSONB";
  if (/string\[\]/i.test(clean)) return "TEXT[]";
  return "TEXT";
}

function mapSqlToExpectedTs(sqlType, isEnum) {
  const t = String(sqlType || "").toUpperCase();
  if (isEnum) return "enum";
  if (/INT|SERIAL|NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL|NUMBER|BIGINT|SMALLINT/.test(t)) return "number";
  if (/BOOL|BIT/.test(t)) return "boolean";
  if (/JSON/.test(t)) return "json";
  return "string";
}

function normalizeTsBaseType(tsType) {
  const clean = String(tsType || "")
    .replace(/\|\s*null\b/g, "")
    .replace(/\bnull\s*\|/g, "")
    .replace(/\|\s*undefined\b/g, "")
    .trim();
  if (/Enums["']?\]?\s*\[/.test(clean) || /^["'][^"']+["'](\s*\|\s*["'][^"']+["'])*$/.test(clean)) {
    return "enum";
  }
  if (/^number$/i.test(clean)) return "number";
  if (/^boolean$/i.test(clean)) return "boolean";
  if (/^json$/i.test(clean) || /^Record</i.test(clean)) return "json";
  return "string";
}

function parseSupabaseTypes(tsText) {
  const raw = String(tsText || "").trim();
  if (!raw) return { error: "database.types.ts content is empty." };

  const dbHeader = raw.match(/(?:export\s+)?(?:type|interface)\s+Database\s*(?:=\s*)?\{/);
  if (!dbHeader) {
    return { error: "Could not locate 'export type Database = { ... }' in TypeScript file." };
  }

  const openIdx = dbHeader.index + dbHeader[0].length - 1;
  const closeIdx = findMatchingDelimiter(raw, openIdx, "{", "}");
  if (closeIdx === -1) return { error: "Unclosed Database type block." };

  const dbBody = raw.slice(openIdx + 1, closeIdx);
  const schemaBlocks = iterateTopLevelBlocks(dbBody);

  const tables = [];
  const relations = [];
  const enums = [];
  const enumNames = new Set();

  for (const sb of schemaBlocks) {
    const schemaName = sb.name;
    const enumsBlock = extractNamedBlock(sb.content, "Enums");
    if (enumsBlock) {
      const enumLines = enumsBlock.content.split(/\r?\n/);
      for (const line of enumLines) {
        const em = line.trim().match(/^(\w+)\s*:\s*([^;]+)/);
        if (em) {
          const vals = Array.from(em[2].matchAll(/["']([^"']+)["']/g)).map((x) => x[1]);
          if (vals.length) {
            enums.push({ schema: schemaName, name: em[1], values: vals });
            enumNames.add(em[1].toLowerCase());
          }
        }
      }
    }

    const tablesBlock = extractNamedBlock(sb.content, "Tables");
    if (!tablesBlock) continue;

    for (const tb of iterateTopLevelBlocks(tablesBlock.content)) {
      const tableName = tb.name;
      const tableId = makeTableId(schemaName, tableName, "public");
      const rowBlock = extractNamedBlock(tb.content, "Row");
      const columns = [];

      if (rowBlock) {
        const lines = rowBlock.content.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.replace(/\/\/.*$/, "").trim().replace(/[;,]$/, "");
          if (!line) continue;
          const fm = line.match(/^("[^"]+"|'[^']+'|\w+)(\?)?\s*:\s*(.+)$/);
          if (!fm) continue;

          const colName = fm[1].replace(/^["']|["']$/g, "");
          const isOpt = Boolean(fm[2]);
          const fullType = fm[3].trim();
          const nullable = isOpt || /\bnull\b/.test(fullType);
          const baseTs = fullType
            .replace(/\|\s*null\b/g, "")
            .replace(/\bnull\s*\|/g, "")
            .trim();

          columns.push({
            name: colName,
            tsType: fullType,
            baseCategory: normalizeTsBaseType(fullType),
            nullable,
            sqlType: mapTsToSqlType(baseTs, enumNames)
          });
        }
      }

      const relBlock = extractNamedBlock(tb.content, "Relationships", "[", "]");
      if (relBlock) {
        let idx = 0;
        while (idx < relBlock.content.length) {
          const oIdx = relBlock.content.indexOf("{", idx);
          if (oIdx === -1) break;
          const cIdx = findMatchingDelimiter(relBlock.content, oIdx, "{", "}");
          if (cIdx === -1) break;

          const objStr = relBlock.content.slice(oIdx + 1, cIdx);
          const colsM = objStr.match(/columns\s*:\s*\[([^\]]+)\]/);
          const refRelM = objStr.match(/referencedRelation\s*:\s*["']([^"']+)["']/);
          const refColsM = objStr.match(/referencedColumns\s*:\s*\[([^\]]+)\]/);
          const oneToOneM = objStr.match(/isOneToOne\s*:\s*(true|false)/);

          if (colsM && refRelM && refColsM) {
            const localCols = Array.from(colsM[1].matchAll(/["']([^"']+)["']/g)).map((x) => x[1]);
            const refCols = Array.from(refColsM[1].matchAll(/["']([^"']+)["']/g)).map((x) => x[1]);
            const refRel = refRelM[1];
            localCols.forEach((lCol, k) => {
              relations.push({
                fromSchema: schemaName,
                fromId: tableId,
                fromCol: lCol,
                toTable: refRel,
                toCol: refCols[k] || "id",
                isOneToOne: oneToOneM ? oneToOneM[1] === "true" : false
              });
            });
          }
          idx = cIdx + 1;
        }
      }

      tables.push({ id: tableId, schema: schemaName, name: tableName, columns });
    }
  }

  if (!tables.length) {
    return { error: "No Tables definitions found inside Database type." };
  }

  return { tables, relations, enums };
}

function supabaseTypesToKes(tsText) {
  const parsed = parseSupabaseTypes(tsText);
  if (parsed.error) throw new Error(parsed.error);

  const lines = ["-- @kes-dialect: postgres"];

  for (const en of parsed.enums) {
    lines.push(`CREATE TYPE ${en.name} AS ENUM (${en.values.map((v) => `'${v}'`).join(", ")});`);
  }
  if (parsed.enums.length) lines.push("");

  const tableIdByName = new Map();
  parsed.tables.forEach((t) => {
    if (!tableIdByName.has(t.name)) tableIdByName.set(t.name, t.id);
  });

  for (const tbl of parsed.tables) {
    const fullName = tbl.schema === "public" ? `public.${tbl.name}` : tbl.id;
    const colLines = tbl.columns.map((c) => {
      const parts = [`    ${c.name}`, c.sqlType];
      if (c.name === "id") parts.push("PRIMARY KEY");
      else if (!c.nullable) parts.push("NOT NULL");
      return parts.join(" ");
    });

    const fks = parsed.relations.filter((r) => r.fromId === tbl.id);
    fks.forEach((r) => {
      const targetId = tableIdByName.get(r.toTable) || r.toTable;
      colLines.push(`    FOREIGN KEY (${r.fromCol}) REFERENCES ${targetId}(${r.toCol})`);
    });

    lines.push(`CREATE TABLE ${fullName} (\n${colLines.join(",\n")}\n);`, "");
  }

  return lines.join("\n").trim() + "\n";
}

function compareSchemaWithTsTypes(schemaData, tsText) {
  const ts = parseSupabaseTypes(tsText);
  if (ts.error) return { error: ts.error };

  const sqlTables = (schemaData.tables || []).filter((t) => !t.isView);
  const sqlMap = new Map(sqlTables.map((t) => [t.id.toLowerCase(), t]));
  const tsMap = new Map(ts.tables.map((t) => [t.id.toLowerCase(), t]));

  const missingInTypes = [];
  const extraInTypes = [];
  const columnDrifts = [];
  const relationshipDrifts = [];

  for (const [key, sqlTbl] of sqlMap.entries()) {
    const tsTbl = tsMap.get(key) || ts.tables.find((t) => t.name.toLowerCase() === sqlTbl.name.toLowerCase());
    if (!tsTbl) {
      missingInTypes.push(sqlTbl.id);
      continue;
    }

    const tsCols = new Map(tsTbl.columns.map((c) => [c.name.toLowerCase(), c]));
    const sqlCols = new Map(sqlTbl.columns.map((c) => [c.name.toLowerCase(), c]));

    for (const col of sqlTbl.columns) {
      const tsCol = tsCols.get(col.name.toLowerCase());
      if (!tsCol) {
        columnDrifts.push({
          table: sqlTbl.id,
          column: col.name,
          kind: "missing_in_types",
          detail: `Column '${sqlTbl.id}.${col.name}' exists in SQL but is missing from database.types.ts.`
        });
        continue;
      }

      const expectedCat = mapSqlToExpectedTs(col.type, col.isEnum);
      if (expectedCat !== tsCol.baseCategory && !(expectedCat === "enum" && tsCol.baseCategory === "string")) {
        columnDrifts.push({
          table: sqlTbl.id,
          column: col.name,
          kind: "type_mismatch",
          detail: `Type mismatch on '${sqlTbl.id}.${col.name}': SQL ${col.type} (expected ${expectedCat}) vs TS '${tsCol.tsType}'.`
        });
      }

      const sqlNullable = !col.notNull && !col.pk;
      if (sqlNullable !== tsCol.nullable) {
        columnDrifts.push({
          table: sqlTbl.id,
          column: col.name,
          kind: "nullable_mismatch",
          detail: `Nullability mismatch on '${sqlTbl.id}.${col.name}': SQL is ${sqlNullable ? "NULLABLE" : "NOT NULL"}, TS is ${tsCol.nullable ? "nullable" : "non-null"}.`
        });
      }
    }

    for (const tsCol of tsTbl.columns) {
      if (!sqlCols.has(tsCol.name.toLowerCase())) {
        columnDrifts.push({
          table: sqlTbl.id,
          column: tsCol.name,
          kind: "extra_in_types",
          detail: `Stale TS column '${sqlTbl.id}.${tsCol.name}' no longer exists in SQL schema.`
        });
      }
    }
  }

  for (const tsTbl of ts.tables) {
    const matched = sqlMap.has(tsTbl.id.toLowerCase()) || sqlTables.some((s) => s.name.toLowerCase() === tsTbl.name.toLowerCase());
    if (!matched) extraInTypes.push(tsTbl.id);
  }

  // Compare Relationships metadata
  const normRel = (fromId, fromCol, toName, toCol) =>
    `${fromId.toLowerCase()}.${fromCol.toLowerCase()}->${toName.split(".").pop().toLowerCase()}.${toCol.toLowerCase()}`;

  const sqlRelSet = new Set(
    (schemaData.relations || [])
      .filter((r) => !r.broken)
      .map((r) => normRel(r.fromId, r.fromCol, r.toId, r.toCol))
  );
  const tsRelSet = new Set(
    ts.relations.map((r) => normRel(r.fromId, r.fromCol, r.toTable, r.toCol))
  );

  for (const r of (schemaData.relations || []).filter((x) => !x.broken)) {
    const sig = normRel(r.fromId, r.fromCol, r.toId, r.toCol);
    if (!tsRelSet.has(sig) && tsMap.has(r.fromId.toLowerCase())) {
      relationshipDrifts.push({
        kind: "missing_in_types",
        detail: `SQL FK '${r.fromId}.${r.fromCol} → ${r.toId}.${r.toCol}' is missing from TS Relationships metadata.`
      });
    }
  }
  for (const r of ts.relations) {
    const sig = normRel(r.fromId, r.fromCol, r.toTable, r.toCol);
    if (!sqlRelSet.has(sig)) {
      relationshipDrifts.push({
        kind: "stale_in_types",
        detail: `Stale TS Relationship '${r.fromId}.${r.fromCol} → ${r.toTable}.${r.toCol}' does not match any FK in SQL.`
      });
    }
  }

  const totalDrifts =
    missingInTypes.length + extraInTypes.length + columnDrifts.length + relationshipDrifts.length;

  const checks = [
    { name: "Tables in SQL match database.types.ts", status: missingInTypes.length + extraInTypes.length === 0 ? "pass" : "fail" },
    { name: "Column names & data types match", status: columnDrifts.some((d) => d.kind !== "nullable_mismatch") ? "fail" : "pass" },
    { name: "Column nullability matches", status: columnDrifts.some((d) => d.kind === "nullable_mismatch") ? "warn" : "pass" },
    { name: "Relationships metadata matches FKs", status: relationshipDrifts.length === 0 ? "pass" : "fail" },
    { name: "Supabase types regeneration command", status: totalDrifts === 0 ? "pass" : "warn", note: "npx supabase gen types typescript --local > database.types.ts" }
  ];

  return {
    isDrifted: totalDrifts > 0,
    totalDrifts,
    checks,
    missingInTypes,
    extraInTypes,
    columnDrifts,
    relationshipDrifts
  };
}

// Item 14: ORM-vs-SQL Consistency Checker
function findMatchingTable(targetTbl, candidates) {
  const n = targetTbl.name.toLowerCase();
  const singular = n.endsWith("s") ? n.slice(0, -1) : n;
  const plural = n.endsWith("s") ? n : `${n}s`;
  return (
    candidates.find((c) => c.id.toLowerCase() === targetTbl.id.toLowerCase()) ||
    candidates.find((c) => c.name.toLowerCase() === n) ||
    candidates.find((c) => c.name.toLowerCase() === singular || c.name.toLowerCase() === plural) ||
    null
  );
}

function compareSchemaWithOrm(baseSchema, ormSchema) {
  const sqlTables = (baseSchema.tables || []).filter((t) => !t.isView);
  const ormTables = (ormSchema.tables || []).filter((t) => !t.isView);

  const missingInOrm = [];
  const extraInOrm = [];
  const columnDrifts = [];
  const matchedOrmIds = new Set();

  for (const sTbl of sqlTables) {
    const oTbl = findMatchingTable(sTbl, ormTables);
    if (!oTbl) {
      missingInOrm.push(sTbl.id);
      continue;
    }
    matchedOrmIds.add(oTbl.id);

    const normCol = (c) => c.toLowerCase().replace(/_/g, "");
    const oCols = new Map(oTbl.columns.map((c) => [normCol(c.name), c]));
    const sCols = new Map(sTbl.columns.map((c) => [normCol(c.name), c]));

    for (const sc of sTbl.columns) {
      const oc = oCols.get(normCol(sc.name));
      if (!oc) {
        columnDrifts.push({
          table: sTbl.id,
          kind: "missing_in_orm",
          detail: `Column '${sTbl.id}.${sc.name}' exists in ${baseSchema.dialectLabel} but is missing in ${ormSchema.dialectLabel} model '${oTbl.name}'.`
        });
        continue;
      }

      const catA = mapSqlToExpectedTs(sc.type, sc.isEnum);
      const catB = mapSqlToExpectedTs(oc.type, oc.isEnum);
      if (catA !== catB && catA !== "enum" && catB !== "enum") {
        columnDrifts.push({
          table: sTbl.id,
          kind: "type_mismatch",
          detail: `Type mismatch on '${sTbl.id}.${sc.name}': ${sc.type} vs ORM ${oc.type}.`
        });
      }
      if (Boolean(sc.notNull) !== Boolean(oc.notNull)) {
        columnDrifts.push({
          table: sTbl.id,
          kind: "nullable_mismatch",
          detail: `Nullability mismatch on '${sTbl.id}.${sc.name}': ${sc.notNull ? "NOT NULL" : "NULL"} vs ORM ${oc.notNull ? "required" : "optional"}.`
        });
      }
    }

    for (const oc of oTbl.columns) {
      if (!sCols.has(normCol(oc.name))) {
        columnDrifts.push({
          table: sTbl.id,
          kind: "extra_in_orm",
          detail: `ORM field '${oTbl.name}.${oc.name}' is missing in ${baseSchema.dialectLabel} table '${sTbl.id}'.`
        });
      }
    }
  }

  for (const oTbl of ormTables) {
    if (!matchedOrmIds.has(oTbl.id)) extraInOrm.push(oTbl.id);
  }

  const totalDrifts = missingInOrm.length + extraInOrm.length + columnDrifts.length;
  return {
    baseDialect: baseSchema.dialectLabel,
    ormDialect: ormSchema.dialectLabel,
    ormFile: ormSchema.file,
    isDrifted: totalDrifts > 0,
    totalDrifts,
    missingInOrm,
    extraInOrm,
    columnDrifts
  };
}

module.exports = {
  parseSupabaseTypes,
  supabaseTypesToKes,
  compareSchemaWithTsTypes,
  compareSchemaWithOrm
};