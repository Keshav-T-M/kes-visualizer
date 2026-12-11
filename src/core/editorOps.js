const { SQL_DIALECT_META } = require("./sqlParser");
const { LAYOUT_LINE_REGEX } = require("./layout");

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendBeforeLayout(rawText, snippet) {
  const clean = String(snippet || "").trim();
  if (!clean) return rawText;

  const match = rawText.match(LAYOUT_LINE_REGEX);
  if (match && match.index !== undefined) {
    const before = rawText.slice(0, match.index).replace(/\s*$/, "");
    const after = rawText.slice(match.index);
    return `${before}\n\n${clean}\n\n${after}`;
  }
  return `${rawText.replace(/\s*$/, "")}\n\n${clean}\n`;
}

function findMatchingDelimiter(str, openIdx, openCh = "(", closeCh = ")") {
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

function splitTopLevelItems(body) {
  const items = [];
  let buf = "";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (!inDouble && ch === "'" && body[i - 1] !== "\\") inSingle = !inSingle;
    else if (!inSingle && ch === '"' && body[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        if (buf.trim()) items.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) items.push(buf.trim());
  return items;
}

function findSqlCreateTableSpan(rawText, tableId) {
  const shortName = tableId.split(".").pop();
  const fullEsc = escapeRegex(tableId);
  const shortEsc = escapeRegex(shortName);

  const re = new RegExp(
    `CREATE\\s+(?:TEMP(?:ORARY)?\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:["\`\\[]?${fullEsc}["\`\\]]?|(?:[A-Za-z0-9_"]+\\.)?["\`\\[]?${shortEsc}["\`\\]]?)\\s*\\(`,
    "i"
  );
  const m = re.exec(rawText);
  if (!m) return null;

  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingDelimiter(rawText, openIdx, "(", ")");
  if (closeIdx === -1) return null;

  // Scan forward to statement-ending semicolon (handles ENGINE=InnoDB, PARTITION BY, INHERITS)
  let stmtEnd = closeIdx + 1;
  let inSingle = false;
  while (stmtEnd < rawText.length) {
    const ch = rawText[stmtEnd];
    if (ch === "'" && rawText[stmtEnd - 1] !== "\\") inSingle = !inSingle;
    else if (!inSingle && ch === ";") {
      stmtEnd++;
      break;
    }
    stmtEnd++;
  }

  return {
    stmtStart: m.index,
    openIdx,
    closeIdx,
    stmtEnd
  };
}

function addForeignKeyConstraint(rawText, dialect, opts) {
  const { fromTable, fromCol, toTable, toCol, onDelete = "" } = opts || {};
  if (!fromTable || !fromCol || !toTable || !toCol) {
    throw new Error("Missing table or column names for Foreign Key constraint.");
  }

  if (!SQL_DIALECT_META[dialect]) {
    throw new Error(`Visual drag-to-connect FK is currently supported for SQL dialects (got '${dialect}').`);
  }

  const safeTbl = fromTable.split(".").pop().replace(/[^A-Za-z0-9_]/g, "_");
  const safeCol = fromCol.replace(/[^A-Za-z0-9_]/g, "_");
  const delClause = onDelete && onDelete !== "NONE" ? ` ON DELETE ${onDelete.toUpperCase()}` : "";
  const snippet =
    `ALTER TABLE ${fromTable}\n` +
    `    ADD CONSTRAINT fk_${safeTbl}_${safeCol}\n` +
    `    FOREIGN KEY (${fromCol}) REFERENCES ${toTable}(${toCol})${delClause};`;

  return appendBeforeLayout(rawText, snippet);
}

function renameTableInSource(rawText, dialect, oldTableId, newName) {
  const cleanNew = String(newName || "").trim();
  if (!cleanNew || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanNew)) {
    throw new Error("New table name must be a valid SQL identifier (letters, numbers, underscores).");
  }

  const parts = String(oldTableId || "").split(".");
  const oldShort = parts.pop();
  const schemaPrefix = parts.length ? parts.join(".") : "";
  const newQualified = schemaPrefix ? `${schemaPrefix}.${cleanNew}` : cleanNew;

  if (oldShort === cleanNew) return rawText;

  // Separate @kes-layout line so we don't accidentally corrupt JSON before updating keys
  const layoutMatch = rawText.match(LAYOUT_LINE_REGEX);
  const layoutLine = layoutMatch ? layoutMatch[0] : "";
  let body = layoutMatch ? rawText.replace(LAYOUT_LINE_REGEX, "__KES_LAYOUT_PLACEHOLDER__") : rawText;

  if (dialect === "prisma") {
    const modelRe = new RegExp(`\\bmodel\\s+${escapeRegex(oldShort)}\\b`, "g");
    body = body.replace(modelRe, `model ${cleanNew}`);
  } else {
    const fullEsc = escapeRegex(oldTableId);
    const shortEsc = escapeRegex(oldShort);

    // Replace qualified occurrences first (e.g. public.orders -> public.customer_orders)
    if (schemaPrefix) {
      body = body.replace(new RegExp(`\\b${fullEsc}\\b`, "g"), newQualified);
    }

    // Replace DDL target occurrences (CREATE/ALTER/DROP TABLE, REFERENCES, ON, COMMENT ON)
    const ddlTargetRe = new RegExp(
      `(\\b(?:TABLE|VIEW|REFERENCES|ON|FROM|INTO|JOIN)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+|ONLY\\s+)?(?:[A-Za-z0-9_"]+\\.)?["\`\\[]?)${shortEsc}(["\`\\]]?\\b)`,
      "gi"
    );
    body = body.replace(ddlTargetRe, `$1${cleanNew}$2`);
  }

  if (layoutLine) {
    // Also migrate layout key if present
    const migratedLayout = layoutLine.replace(
      new RegExp(`"${escapeRegex(oldTableId)}"`, "g"),
      `"${newQualified}"`
    );
    body = body.replace("__KES_LAYOUT_PLACEHOLDER__", migratedLayout);
  }

  return body;
}

function deleteTableFromSource(rawText, dialect, tableId) {
  if (dialect === "prisma") {
    const shortName = tableId.split(".").pop();
    const re = new RegExp(`model\\s+${escapeRegex(shortName)}\\s*\\{`);
    const m = re.exec(rawText);
    if (!m) throw new Error(`Prisma model '${shortName}' not found.`);
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(rawText, openIdx, "{", "}");
    if (closeIdx === -1) throw new Error(`Malformed Prisma model '${shortName}'.`);
    return (rawText.slice(0, m.index) + rawText.slice(closeIdx + 1)).replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  const span = findSqlCreateTableSpan(rawText, tableId);
  if (span) {
    return (rawText.slice(0, span.stmtStart) + rawText.slice(span.stmtEnd)).replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  // Fallback for CREATE VIEW
  const shortEsc = escapeRegex(tableId.split(".").pop());
  const viewRe = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:MATERIALIZED\\s+)?VIEW\\s+(?:[A-Za-z0-9_"]+\\.)?["\`\\[]?${shortEsc}["\`\\]]?[\\s\\S]*?;`,
    "i"
  );
  if (viewRe.test(rawText)) {
    return rawText.replace(viewRe, "").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  throw new Error(`Could not locate table or view definition for '${tableId}'.`);
}

function renameColumnInSource(rawText, dialect, tableId, oldCol, newCol) {
  const cleanNew = String(newCol || "").trim();
  if (!cleanNew || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanNew)) {
    throw new Error("New column name must be a valid SQL identifier.");
  }
  if (oldCol === cleanNew) return rawText;

  if (dialect === "prisma") {
    const shortName = tableId.split(".").pop();
    const re = new RegExp(`model\\s+${escapeRegex(shortName)}\\s*\\{`);
    const m = re.exec(rawText);
    if (!m) throw new Error(`Prisma model '${shortName}' not found.`);
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(rawText, openIdx, "{", "}");
    const block = rawText.slice(openIdx + 1, closeIdx);
    const updatedBlock = block.replace(new RegExp(`(^\\s*)${escapeRegex(oldCol)}(\\s+)`, "m"), `$1${cleanNew}$2`);
    return rawText.slice(0, openIdx + 1) + updatedBlock + rawText.slice(closeIdx);
  }

  const span = findSqlCreateTableSpan(rawText, tableId);
  if (!span) throw new Error(`Could not locate CREATE TABLE for '${tableId}'.`);

  const body = rawText.slice(span.openIdx + 1, span.closeIdx);
  const items = splitTopLevelItems(body);
  let found = false;

  const oldEsc = escapeRegex(oldCol);
  const colLeadRe = new RegExp(`^(["\`\\[]?)${oldEsc}(["\`\\]]?\\s+)`, "i");
  const constraintColRe = new RegExp(`\\b${oldEsc}\\b`, "g");

  const nextItems = items.map((item) => {
    if (colLeadRe.test(item)) {
      found = true;
      return item.replace(colLeadRe, `$1${cleanNew}$2`);
    }
    if (/^(?:CONSTRAINT\s+\S+\s+)?(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY)\s*\(/i.test(item)) {
      return item.replace(/\(([^)]+)\)/, (match, inside) => `(${inside.replace(constraintColRe, cleanNew)})`);
    }
    return item;
  });

  if (!found) throw new Error(`Column '${oldCol}' not found inside '${tableId}'.`);

  const rebuilt = `\n    ${nextItems.join(",\n    ")}\n`;
  return rawText.slice(0, span.openIdx + 1) + rebuilt + rawText.slice(span.closeIdx);
}

function deleteColumnFromSource(rawText, dialect, tableId, colName) {
  if (dialect === "prisma") {
    const shortName = tableId.split(".").pop();
    const re = new RegExp(`model\\s+${escapeRegex(shortName)}\\s*\\{`);
    const m = re.exec(rawText);
    if (!m) throw new Error(`Prisma model '${shortName}' not found.`);
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(rawText, openIdx, "{", "}");
    const block = rawText.slice(openIdx + 1, closeIdx);
    const lines = block.split(/\r?\n/).filter((l) => !new RegExp(`^\\s*${escapeRegex(colName)}\\s+`).test(l));
    return rawText.slice(0, openIdx + 1) + lines.join("\n") + rawText.slice(closeIdx);
  }

  const span = findSqlCreateTableSpan(rawText, tableId);
  if (!span) throw new Error(`Could not locate CREATE TABLE for '${tableId}'.`);

  const body = rawText.slice(span.openIdx + 1, span.closeIdx);
  const items = splitTopLevelItems(body);
  const colLeadRe = new RegExp(`^["\`\\[]?${escapeRegex(colName)}["\`\\]]?\\s+`, "i");

  const nextItems = items.filter((item) => !colLeadRe.test(item));
  if (nextItems.length === items.length) {
    throw new Error(`Column '${colName}' not found inside '${tableId}'.`);
  }

  const remainingCols = nextItems.filter(
    (it) => !/^(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX|KEY)\b/i.test(it)
  );
  if (!remainingCols.length) {
    throw new Error(`Cannot delete the last remaining column in '${tableId}'. Delete the table instead.`);
  }

  const rebuilt = `\n    ${nextItems.join(",\n    ")}\n`;
  return rawText.slice(0, span.openIdx + 1) + rebuilt + rawText.slice(span.closeIdx);
}

module.exports = {
  addForeignKeyConstraint,
  renameTableInSource,
  deleteTableFromSource,
  renameColumnInSource,
  deleteColumnFromSource
};