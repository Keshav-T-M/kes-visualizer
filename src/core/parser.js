const path = require("path");
const { SQL_DIALECT_META, parseSqlSchema, makeTableId } = require("./sqlParser");
const { ORM_DIALECT_META, parseOrmSchema } = require("./ormParser");
const {
  LAYOUT_LINE_REGEX,
  getCommentPrefix,
  extractSavedLayout,
  upsertLayoutComment
} = require("./layout");
const { auditSchema } = require("./auditor");
const { listAvailableRoles } = require("./security");
const { inferLegacyRelations } = require("./inference");
const { buildBehaviorGraph } = require("./behavior");
const { buildPartitionInfo } = require("./partitions");
const { buildCacheKey, getCachedParse, setCachedParse, clearParseCache } = require("./parseCache");

const ALL_DIALECTS = new Set([
  ...Object.keys(SQL_DIALECT_META),
  ...Object.keys(ORM_DIALECT_META)
]);

function detectDialect(rawText, fileName = "") {
  const ext = path.extname(fileName || "").toLowerCase();
  const body = String(rawText || "");

  if (ext === ".prisma" || /\bmodel\s+\w+\s*\{/.test(body)) return "prisma";
  if (ext === ".ts" || ext === ".js" || /\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/.test(body)) {
    if (/\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/.test(body)) return "drizzle";
  }
  if (ext === ".py" || /\b(?:Column|mapped_column)\s*\(/.test(body)) {
    if (/\b(?:Column|mapped_column)\s*\(/.test(body)) return "sqlalchemy";
  }

  if (/\bAUTOINCREMENT\b|\bWITHOUT\s+ROWID\b|\bPRAGMA\b/i.test(body)) return "sqlite";
  if (/\bIDENTITY\s*\(|\bNVARCHAR\b|\[dbo\]\./i.test(body)) return "tsql";
  if (/\bVARCHAR2\b|\bSYSDATE\b/i.test(body)) return "oracle";
  if (/\bENGINE\s*=\s*\w*MergeTree/i.test(body)) return "clickhouse";
  if (/\bAUTO_INCREMENT\b|\bENGINE\s*=\s*(InnoDB|MyISAM)/i.test(body) || /`[^`]+`/.test(body)) return "mysql";
  return "postgres";
}

function convertSourceToKes(rawText, fileName) {
  const trimmed = String(rawText || "").trim();
  const firstLine = (trimmed.split(/\r?\n/)[0] || "").trim();
  if (/^(?:--|\/\/|#)\s*@kes-dialect\s*:/i.test(firstLine)) return trimmed + "\n";
  const dialect = detectDialect(trimmed, fileName);
  const prefix = getCommentPrefix(dialect);
  return `${prefix} @kes-dialect: ${dialect}\n${trimmed}\n`;
}

function appendSnippetBeforeLayout(rawText, snippet) {
  const cleanSnippet = String(snippet || "").trim();
  if (!cleanSnippet) return rawText;

  const match = rawText.match(LAYOUT_LINE_REGEX);
  if (match && match.index !== undefined) {
    const before = rawText.slice(0, match.index).replace(/\s*$/, "");
    const after = rawText.slice(match.index);
    return `${before}\n\n${cleanSnippet}\n\n${after}`;
  }
  return `${rawText.replace(/\s*$/, "")}\n\n${cleanSnippet}\n`;
}

function insertColumnIntoKes(rawText, dialect, tableId, colDef) {
  const shortName = tableId.split(".").pop();
  const escapedFull = tableId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedShort = shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  if (SQL_DIALECT_META[dialect]) {
    const regex = new RegExp(
      `CREATE\\s+(?:TEMP(?:ORARY)?\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:["\`\\[]?${escapedFull}["\`\\]]?|["\`\\[]?${escapedShort}["\`\\]]?)\\s*\\(`,
      "i"
    );
    const m = regex.exec(rawText);
    if (!m) return appendSnippetBeforeLayout(rawText, `ALTER TABLE ${tableId} ADD COLUMN ${colDef};`);

    const openIdx = m.index + m[0].length - 1;
    let depth = 0, closeIdx = -1, inSingle = false;
    for (let i = openIdx; i < rawText.length; i++) {
      const ch = rawText[i];
      if (ch === "'" && rawText[i - 1] !== "\\") inSingle = !inSingle;
      else if (!inSingle) {
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) { closeIdx = i; break; }
        }
      }
    }
    if (closeIdx === -1) return rawText;

    const beforeClose = rawText.slice(0, closeIdx).replace(/\s*$/, "");
    const afterClose = rawText.slice(closeIdx);
    const needsComma = !beforeClose.endsWith(",") && !beforeClose.endsWith("(");
    return `${beforeClose}${needsComma ? "," : ""}\n    ${colDef}\n${afterClose}`;
  }

  if (dialect === "prisma") {
    const regex = new RegExp(`model\\s+${escapedShort}\\s*\\{`);
    const m = regex.exec(rawText);
    if (!m) return rawText;
    const closeIdx = rawText.indexOf("}", m.index + m[0].length);
    if (closeIdx === -1) return rawText;
    return `${rawText.slice(0, closeIdx)}  ${colDef}\n${rawText.slice(closeIdx)}`;
  }

  return rawText;
}

function parseKesContent(rawText, fileName, options = {}) {
  const cacheKey = options.bypassCache ? null : buildCacheKey(rawText, fileName, options);
  if (cacheKey) {
    const hit = getCachedParse(cacheKey);
    if (hit) return { ...hit, fromCache: true };
  }

  const startMs = Date.now();
  const allowAutoDetect = Boolean(options.allowAutoDetect);
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    return { error: "File is empty. Add a dialect header on line 1 and structured schema definitions." };
  }

  const lines = trimmed.split(/\r?\n/);
  const headerMatch = lines[0].trim().match(/^(?:--|\/\/|#)\s*@kes-dialect\s*:\s*([a-z0-9_]+)\s*$/i);

  let dialect = null;
  let bodyLines = lines;
  const extraDiagnostics = [];

  if (headerMatch) {
    dialect = headerMatch[1].toLowerCase();
    bodyLines = lines.slice(1);
    if (!ALL_DIALECTS.has(dialect)) {
      return { error: `Unsupported dialect '${dialect}'. Supported dialects: ${Array.from(ALL_DIALECTS).join(", ")}.` };
    }
  } else if (allowAutoDetect) {
    dialect = detectDialect(trimmed, fileName);
    extraDiagnostics.push({ category: "info", summary: `Existing source mode: auto-detected dialect '${dialect}'.` });
  } else {
    return {
      error:
        "Missing or invalid header on line 1. Start with '-- @kes-dialect: postgres' " +
        "(supported: postgres, mysql, mariadb, sqlite, tsql, oracle, duckdb, clickhouse, prisma, drizzle, sqlalchemy)."
    };
  }

  const savedLayout = options.sidecarLayout || extractSavedLayout(rawText);
  const bodyWithoutLayout = bodyLines.filter((l) => !LAYOUT_LINE_REGEX.test(l.trim())).join("\n").trim();
  if (!bodyWithoutLayout) return { error: "No schema definitions found after the dialect header." };

  const result = SQL_DIALECT_META[dialect]
    ? parseSqlSchema(bodyWithoutLayout, dialect)
    : parseOrmSchema(bodyWithoutLayout, dialect);

  if (result.error) return result;

  const {
    dialectLabel,
    defaultSchema,
    tables: rawTables,
    relations: rawRelations,
    enums,
    rlsTables,
    forceRlsTables = new Set(),
    policyCounts,
    indexedCols,
    indexes = [],
    diagnostics = [],
    tableComments = new Map(),
    columnComments = new Map(),
    triggers = [],
    partitionChildren = [],
    securityModel = { policies: [], privileges: [], defaultPrivileges: [], roleGrants: [], rolesMeta: {}, functions: [] }
  } = result;

  const tablesMap = new Map();
  const shortNameIndex = new Map();

  for (const t of rawTables) {
    const id = makeTableId(t.schema, t.name, defaultSchema);
    const idLower = id.toLowerCase();

    const cols = t.columns.map((c) => {
      const baseType = c.type.replace(/\(.*\)|\[\]/g, "").toLowerCase();
      const enumInfo = enums.get(baseType);
      const isIndexed =
        c.pk ||
        c.unique ||
        indexedCols.has(`${idLower}.${c.name.toLowerCase()}`) ||
        indexedCols.has(`${t.name.toLowerCase()}.${c.name.toLowerCase()}`);

      const colComment =
        columnComments.get(`${idLower}.${c.name.toLowerCase()}`) ||
        columnComments.get(`${t.name.toLowerCase()}.${c.name.toLowerCase()}`) ||
        "";

      return {
        ...c,
        defaultVal: c.defaultVal || "",
        checkExpr: c.checkExpr || "",
        comment: colComment,
        indexed: isIndexed,
        isEnum: Boolean(enumInfo),
        enumValues: enumInfo ? enumInfo.values : null
      };
    });

    const tableObj = {
      id,
      schema: t.schema || defaultSchema,
      name: t.name,
      comment: tableComments.get(idLower) || tableComments.get(t.name.toLowerCase()) || "",
      checks: t.checks || [],
      partitioning: t.partitioning || null,
      inherits: t.inherits || [],
      isView: Boolean(t.isView),
      securityInvoker: Boolean(t.securityInvoker),
      rlsEnabled: rlsTables.has(idLower) || rlsTables.has(t.name.toLowerCase()),
      forceRls: forceRlsTables.has(idLower) || forceRlsTables.has(t.name.toLowerCase()),
      policyCount: policyCounts.get(idLower) || policyCounts.get(t.name.toLowerCase()) || 0,
      columns: cols
    };

    tablesMap.set(id, tableObj);
    if (!shortNameIndex.has(t.name)) shortNameIndex.set(t.name, []);
    shortNameIndex.get(t.name).push(id);
  }

  const relations = [];
  const initialIssues = [];
  const isSqlDialect = Boolean(SQL_DIALECT_META[dialect]);

  for (const r of rawRelations) {
    const fromId = makeTableId(r.fromSchema, r.fromTable, defaultSchema);
    let toId = makeTableId(r.toSchema, r.toTable, defaultSchema);

    if (!tablesMap.has(toId)) {
      const candidates = shortNameIndex.get(r.toTable) || [];
      if (candidates.length === 1) toId = candidates[0];
    }

    const fromTbl = tablesMap.get(fromId);
    const toTbl = tablesMap.get(toId);
    let broken = false;

    if (!toTbl) {
      broken = true;
      initialIssues.push({
        severity: "error",
        category: "schema",
        table: fromId,
        msg: `FK ${fromId}.${r.fromCol} references missing table '${toId}'.`,
        fixSql: isSqlDialect ? `CREATE TABLE ${toId} (\n    ${r.toCol} INT PRIMARY KEY\n);` : ""
      });
    } else if (!toTbl.columns.some((c) => c.name === r.toCol)) {
      broken = true;
      initialIssues.push({
        severity: "error",
        category: "schema",
        table: fromId,
        msg: `FK ${fromId}.${r.fromCol} references missing column '${toId}.${r.toCol}'.`,
        fixSql: ""
      });
    }

    let cardinality = "1:N";
    if (fromTbl) {
      const colObj = fromTbl.columns.find((c) => c.name === r.fromCol);
      if (colObj) {
        colObj.fk = true;
        const pkCount = fromTbl.columns.filter((c) => c.pk).length;
        if (colObj.unique || (colObj.pk && pkCount === 1)) cardinality = "1:1";
      }
    }

    relations.push({
      fromId,
      fromCol: r.fromCol,
      toId,
      toCol: r.toCol,
      onDelete: r.onDelete || "",
      cardinality,
      isSelfRef: fromId === toId,
      broken
    });
  }

  const tablesArr = Array.from(tablesMap.values());
  const inferredRelations = inferLegacyRelations(tablesArr, relations);
  const behaviorGraph = buildBehaviorGraph(tablesArr, triggers, securityModel.functions || []);
  const partitions = buildPartitionInfo(tablesArr, partitionChildren, indexes);

  for (const pw of partitions.partitionWarnings) initialIssues.push(pw);
  for (const rw of behaviorGraph.recursiveWarnings) {
    initialIssues.push({
      severity: "warn",
      category: "behavior",
      table: behaviorGraph.tablesWithTriggers[0] || "",
      msg: rw,
      fixSql: ""
    });
  }

  const { healthScore, healthIssues } = auditSchema({
    dialect,
    isSqlDialect,
    tablesMap,
    relations,
    indexes,
    rlsTables,
    securityModel,
    initialIssues
  });

  const schemas = Array.from(new Set(tablesArr.map((t) => t.schema)));
  const output = {
    file: fileName,
    dialect,
    dialectLabel,
    isSqlDialect,
    sourceMode: options.sourceMode || "native",
    readOnly: Boolean(options.readOnly),
    sidecarActive: Boolean(options.sidecarActive),
    diagnostics: [...extraDiagnostics, ...diagnostics],
    schemas,
    tables: tablesArr,
    relations,
    inferredRelations,
    indexes,
    triggers,
    behaviorGraph,
    partitions,
    enums: Array.from(enums.values()),
    availableRoles: listAvailableRoles(securityModel),
    securityModel,
    healthScore,
    healthIssues,
    savedLayout,
    parseMs: Date.now() - startMs,
    fromCache: false
  };

  if (cacheKey) setCachedParse(cacheKey, output);
  return output;
}

function computeSchemaDiff(oldSchema, newSchema) {
  const oldMap = new Map(oldSchema.tables.map((t) => [t.id, t]));
  const newMap = new Map(newSchema.tables.map((t) => [t.id, t]));

  const addedTables = [], removedTables = [], tableDiffs = {};
  const migrationLines = [`-- Auto-generated Migration SQL (${newSchema.dialectLabel})`];
  const migrationRisks = [];

  for (const [id, newTbl] of newMap.entries()) {
    const oldTbl = oldMap.get(id);
    if (!oldTbl) {
      addedTables.push(id);
      const colSql = newTbl.columns
        .map((c) => `    ${c.name} ${c.type}${c.pk ? " PRIMARY KEY" : ""}${c.notNull && !c.pk ? " NOT NULL" : ""}`)
        .join(",\n");
      migrationLines.push(``, `CREATE TABLE ${id} (\n${colSql}\n);`);
      continue;
    }

    const oldCols = new Map(oldTbl.columns.map((c) => [c.name, c]));
    const newCols = new Map(newTbl.columns.map((c) => [c.name, c]));
    const addedCols = [], removedCols = [], modifiedCols = [];

    for (const [cName, cObj] of newCols.entries()) {
      const prev = oldCols.get(cName);
      if (!prev) {
        addedCols.push(cName);
        migrationLines.push(`ALTER TABLE ${id} ADD COLUMN ${cName} ${cObj.type}${cObj.notNull ? " NOT NULL" : ""};`);
        if (cObj.notNull) {
          migrationRisks.push({ level: "high", msg: `LOCK / FAILURE RISK: Adding NOT NULL column '${id}.${cName}' without a DEFAULT fails on non-empty tables.` });
        }
      } else if (prev.type !== cObj.type || prev.notNull !== cObj.notNull) {
        modifiedCols.push({ name: cName, oldType: prev.type, newType: cObj.type });
        if (prev.type !== cObj.type) {
          migrationLines.push(
            newSchema.dialect === "postgres"
              ? `ALTER TABLE ${id} ALTER COLUMN ${cName} TYPE ${cObj.type};`
              : `ALTER TABLE ${id} MODIFY COLUMN ${cName} ${cObj.type};`
          );
          migrationRisks.push({ level: "high", msg: `TABLE REWRITE RISK: Changing '${id}.${cName}' from ${prev.type} to ${cObj.type} acquires an ACCESS EXCLUSIVE lock.` });
        }
        if (!prev.notNull && cObj.notNull) {
          migrationLines.push(
            newSchema.dialect === "postgres"
              ? `ALTER TABLE ${id} ALTER COLUMN ${cName} SET NOT NULL;`
              : `ALTER TABLE ${id} MODIFY COLUMN ${cName} ${cObj.type} NOT NULL;`
          );
          migrationRisks.push({ level: "warn", msg: `VALIDATION LOCK: Setting NOT NULL on '${id}.${cName}' scans the whole table unless pre-validated with CHECK NOT VALID.` });
        }
      }
    }

    for (const cName of oldCols.keys()) {
      if (!newCols.has(cName)) {
        removedCols.push(cName);
        migrationLines.push(`ALTER TABLE ${id} DROP COLUMN ${cName};`);
        migrationRisks.push({ level: "high", msg: `DATA LOSS RISK: Dropping column '${id}.${cName}' breaks running app instances still reading this column.` });
      }
    }

    if (addedCols.length || removedCols.length || modifiedCols.length) {
      tableDiffs[id] = { addedCols, removedCols, modifiedCols };
    }
  }

  for (const id of oldMap.keys()) {
    if (!newMap.has(id)) {
      removedTables.push(id);
      migrationLines.push(`DROP TABLE ${id};`);
      migrationRisks.push({ level: "high", msg: `DESTRUCTIVE CHANGE: Dropping table '${id}' permanently destroys all rows.` });
    }
  }

  const hasStaticErrors = (newSchema.healthIssues || []).some((i) => i.severity === "error");
  const verificationStatus = [
    { id: "generated", label: "Generated, not tested", state: "info" },
    { id: "static", label: hasStaticErrors ? "Static validation: Errors found" : "Static validation passed", state: hasStaticErrors ? "fail" : "pass" },
    { id: "sandbox", label: "Applied in test DB: Not verified", state: "unverified" },
    { id: "integrity", label: "Data integrity checks: Not verified", state: "unverified" },
    { id: "prod", label: "Production compatibility not verified", state: "warn" }
  ];

  return {
    addedTables,
    removedTables,
    tableDiffs,
    migrationSql: migrationLines.length > 1 ? migrationLines.join("\n") : "-- No structural schema differences compared to Git HEAD.",
    migrationRisks,
    verificationStatus
  };
}

module.exports = {
  parseKesContent,
  clearParseCache,
  detectDialect,
  convertSourceToKes,
  computeSchemaDiff,
  upsertLayoutComment,
  appendSnippetBeforeLayout,
  insertColumnIntoKes
};