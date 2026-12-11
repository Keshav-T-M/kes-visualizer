const fs = require("fs");
const path = require("path");

function stripComments(sql) {
  return String(sql || "")
    .replace(/--.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function cleanIdent(raw) {
  return String(raw || "").trim().replace(/^["`[]|["`\]]$/g, "");
}

function findTableMatch(schemaData, rawRef) {
  const cleaned = cleanIdent(rawRef).toLowerCase();
  const short = cleaned.split(".").pop();
  return (
    (schemaData.tables || []).find((t) => t.id.toLowerCase() === cleaned) ||
    (schemaData.tables || []).find((t) => `${t.schema}.${t.name}`.toLowerCase() === cleaned) ||
    (schemaData.tables || []).find((t) => t.name.toLowerCase() === short) ||
    null
  );
}

function analyzeQueryImpact(schemaData, rawQuery) {
  const sql = stripComments(rawQuery).trim();
  if (!sql) return { error: "Enter or paste a SQL query to analyze." };

  const opMatch = sql.match(/^(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i);
  let operation = opMatch ? opMatch[1].toUpperCase() : "SELECT";
  if (operation === "WITH") {
    if (/\bDELETE\s+FROM\b/i.test(sql)) operation = "DELETE";
    else if (/\bUPDATE\b/i.test(sql)) operation = "UPDATE";
    else if (/\bINSERT\s+INTO\b/i.test(sql)) operation = "INSERT";
    else operation = "SELECT";
  }

  const readTables = new Set();
  const writeTables = new Set();
  const aliasMap = new Map(); // aliasLower -> tableObj

  const registerRef = (rawTbl, alias, isWrite) => {
    const tbl = findTableMatch(schemaData, rawTbl);
    if (!tbl) return;
    if (isWrite) writeTables.add(tbl.id);
    else readTables.add(tbl.id);
    aliasMap.set(tbl.name.toLowerCase(), tbl);
    aliasMap.set(tbl.id.toLowerCase(), tbl);
    if (alias && !/^(ON|WHERE|SET|VALUES|INNER|LEFT|RIGHT|FULL|CROSS|JOIN|ORDER|GROUP|LIMIT|AS|RETURNING)$/i.test(alias)) {
      aliasMap.set(cleanIdent(alias).toLowerCase(), tbl);
    }
  };

  // Detect write targets
  for (const m of sql.matchAll(/\bINSERT\s+INTO\s+([^\s(]+)/gi)) registerRef(m[1], null, true);
  for (const m of sql.matchAll(/\bUPDATE\s+([^\s]+)(?:\s+(?:AS\s+)?(\w+))?/gi)) registerRef(m[1], m[2], true);
  for (const m of sql.matchAll(/\bDELETE\s+FROM\s+([^\s]+)(?:\s+(?:AS\s+)?(\w+))?/gi)) registerRef(m[1], m[2], true);

  // Detect read targets (FROM / JOIN)
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+([^\s(,;]+)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    const isDeleteFrom = operation === "DELETE" && /\bDELETE\s+FROM\s+$/i.test(sql.slice(0, m.index + 5));
    registerRef(m[1], m[2], isDeleteFrom);
  }

  const touchedIds = new Set([...readTables, ...writeTables]);
  const touchedTables = (schemaData.tables || []).filter((t) => touchedIds.has(t.id));

  // Resolve referenced columns (qualified alias.col + bare names inside single-table or unique matches)
  const touchedCols = new Set();
  for (const m of sql.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const tbl = aliasMap.get(m[1].toLowerCase());
    if (tbl) {
      const col = tbl.columns.find((c) => c.name.toLowerCase() === m[2].toLowerCase());
      if (col) touchedCols.add(`${tbl.id}.${col.name}`);
    }
  }
  for (const tbl of touchedTables) {
    for (const col of tbl.columns) {
      const re = new RegExp(`\\b${col.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      if (re.test(sql)) touchedCols.add(`${tbl.id}.${col.name}`);
    }
  }

  // Extract JOIN & WHERE columns to check index coverage
  const predicateCols = new Set();
  const joinPaths = [];
  for (const m of sql.matchAll(/\bON\s+([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)/gi)) {
    const t1 = aliasMap.get(m[1].toLowerCase());
    const t2 = aliasMap.get(m[3].toLowerCase());
    if (t1 && t2) {
      joinPaths.push(`${t1.id}.${m[2]} = ${t2.id}.${m[4]}`);
      predicateCols.add(`${t1.id}.${m[2]}`);
      predicateCols.add(`${t2.id}.${m[4]}`);
    }
  }

  const whereMatch = sql.match(/\bWHERE\s+([\s\S]+?)(?=\bORDER\s+BY\b|\bGROUP\s+BY\b|\bLIMIT\b|;|$)/i);
  if (whereMatch) {
    for (const m of whereMatch[1].matchAll(/\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\b/g)) {
      const tbl = aliasMap.get(m[1].toLowerCase());
      if (tbl) predicateCols.add(`${tbl.id}.${m[2]}`);
    }
  }

  const indexChecks = [];
  for (const fullCol of predicateCols) {
    const parts = fullCol.split(".");
    const colName = parts.pop();
    const tblId = parts.join(".");
    const tbl = touchedTables.find((t) => t.id === tblId);
    const colObj = tbl?.columns.find((c) => c.name.toLowerCase() === colName.toLowerCase());
    if (colObj) {
      indexChecks.push({
        column: `${tbl.id}.${colObj.name}`,
        indexed: Boolean(colObj.indexed || colObj.pk || colObj.unique),
        fixSql: colObj.indexed ? "" : `CREATE INDEX idx_${tbl.name}_${colObj.name} ON ${tbl.id} (${colObj.name});`
      });
    }
  }

  const views = touchedTables.filter((t) => t.isView).map((t) => t.id);

  // Affected RLS policies
  const sm = schemaData.securityModel || {};
  const affectedPolicies = (sm.policies || []).filter((p) =>
    touchedTables.some(
      (t) =>
        (p.tableKey === t.id.toLowerCase() || p.tableKey === t.name.toLowerCase()) &&
        (p.command === "ALL" || p.command === operation)
    )
  );

  // Affected write triggers
  const affectedTriggers = (schemaData.triggers || []).filter(
    (tr) =>
      Array.from(writeTables).some(
        (wId) => tr.tableKey === wId.toLowerCase() || tr.tableKey === wId.split(".").pop().toLowerCase()
      ) && tr.events.includes(operation)
  );

  return {
    operation,
    readTables: Array.from(readTables),
    writeTables: Array.from(writeTables),
    touchedColumns: Array.from(touchedCols),
    joinPaths,
    indexChecks,
    views,
    affectedPolicies,
    affectedTriggers,
    note: "Static analysis only — does not claim runtime PostgreSQL/MySQL query planner estimates."
  };
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", ".next", "build", "__pycache__"]);
const SCAN_EXTS = new Set([".sql", ".kes", ".ts", ".tsx", ".js", ".jsx", ".py", ".prisma"]);

function scanWorkspaceReferences(rootDir, tableName, columnName = "") {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const shortTbl = String(tableName || "").split(".").pop();
  if (!shortTbl) return [];

  const target = columnName ? String(columnName).trim() : shortTbl;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`\\b${escaped}\\b`, "i");
  const matches = [];
  let scannedFiles = 0;

  function walk(dir) {
    if (scannedFiles > 600 || matches.length > 200) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (scannedFiles > 600 || matches.length > 200) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full);
      } else if (ent.isFile() && SCAN_EXTS.has(path.extname(ent.name).toLowerCase())) {
        scannedFiles++;
        let text = "";
        try {
          const stat = fs.statSync(full);
          if (stat.size > 512 * 1024) continue;
          text = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (matches.length <= 200 && regex.test(line)) {
            matches.push({
              file: path.relative(rootDir, full).replace(/\\/g, "/"),
              line: idx + 1,
              preview: line.trim().slice(0, 120)
            });
          }
        });
      }
    }
  }

  walk(rootDir);
  return matches;
}

module.exports = { analyzeQueryImpact, scanWorkspaceReferences };