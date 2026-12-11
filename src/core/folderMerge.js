const fs = require("fs");
const path = require("path");
const { parseKesContent, detectDialect } = require("./parser");
const { LAYOUT_LINE_REGEX, getCommentPrefix, readSidecarLayout } = require("./layout");

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", ".vscode", "__pycache__"]);
const DIALECT_HEADER_REGEX = /^(?:--|\/\/|#)\s*@kes-dialect\s*:\s*([a-z0-9_]+)\s*$/i;
const SQL_DIALECTS = new Set(["postgres", "mysql", "mariadb", "sqlite", "tsql", "oracle", "duckdb", "clickhouse"]);

function collectSchemaFiles(folderPath, maxDepth = 3) {
  const results = [];

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    // Sort deterministically so numbered migrations (001_, 002_, ...) apply in exact order
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (ext === ".sql" || ext === ".kes") {
          results.push(full);
        }
      }
    }
  }

  walk(folderPath, 0);
  return results;
}

function stripKesDirectives(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  let declaredDialect = null;
  const kept = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (i === 0) {
      const dm = trimmed.match(DIALECT_HEADER_REGEX);
      if (dm) {
        declaredDialect = dm[1].toLowerCase();
        continue;
      }
    }
    if (LAYOUT_LINE_REGEX.test(trimmed)) continue;
    kept.push(lines[i]);
  }

  return { declaredDialect, body: kept.join("\n").trim() };
}

function mergeFolderSchemas(folderPath, options = {}) {
  const resolved = path.resolve(String(folderPath || ""));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { error: `Folder not found: ${resolved}` };
  }

  const files = collectSchemaFiles(resolved, options.maxDepth ?? 3);
  if (!files.length) {
    return { error: `No .sql or .kes schema files found inside '${path.basename(resolved)}'.` };
  }

  const fileEntries = [];
  let chosenDialect = null;

  for (const filePath of files) {
    const rel = path.relative(resolved, filePath).replace(/\\/g, "/");
    const raw = fs.readFileSync(filePath, "utf8");
    const { declaredDialect, body } = stripKesDirectives(raw);
    if (!body) continue;

    // Skip non-SQL ORM .kes files when building a merged SQL folder view
    if (declaredDialect && !SQL_DIALECTS.has(declaredDialect)) {
      fileEntries.push({ rel, skipped: true, reason: `Skipped ORM file (${declaredDialect}) in SQL folder merge.` });
      continue;
    }

    if (!chosenDialect && declaredDialect) chosenDialect = declaredDialect;
    fileEntries.push({ rel, body, skipped: false });
  }

  const activeEntries = fileEntries.filter((e) => !e.skipped);
  if (!activeEntries.length) {
    return { error: `No SQL schema definitions found inside '${path.basename(resolved)}'.` };
  }

  const combinedRaw = activeEntries.map((e) => e.body).join("\n\n");
  const dialect = chosenDialect || detectDialect(combinedRaw, "merged.sql");
  const prefix = getCommentPrefix(dialect);

  const mergedBlocks = [`${prefix} @kes-dialect: ${dialect}`];
  for (const entry of activeEntries) {
    mergedBlocks.push(`${prefix} === Source: ${entry.rel} ===`);
    mergedBlocks.push(entry.body);
  }
  const mergedText = mergedBlocks.join("\n\n") + "\n";

  const folderName = path.basename(resolved);
  const virtualFilePath = path.join(resolved, `${folderName}_merged.sql`);
  const sidecarLayout = options.sidecarLayout || readSidecarLayout(virtualFilePath);

  const schema = parseKesContent(mergedText, `${folderName}/ (${activeEntries.length} files)`, {
    allowAutoDetect: false,
    sourceMode: "existing",
    readOnly: true,
    sidecarActive: Boolean(sidecarLayout),
    sidecarLayout
  });

  if (schema.error) return { error: schema.error, mergedText, files: activeEntries.map((e) => e.rel) };

  const mergeDiagnostics = [
    {
      category: "info",
      summary: `Merged ${activeEntries.length} schema file(s) from '${folderName}/': ${activeEntries.map((e) => e.rel).join(", ")}`
    },
    ...fileEntries
      .filter((e) => e.skipped)
      .map((e) => ({ category: "unsupported_object", summary: `${e.rel}: ${e.reason}` }))
  ];

  schema.diagnostics = [...mergeDiagnostics, ...(schema.diagnostics || [])];
  schema.mergedFiles = activeEntries.map((e) => e.rel);

  return {
    folderPath: resolved,
    folderName,
    virtualFilePath,
    dialect,
    files: activeEntries.map((e) => e.rel),
    mergedText,
    schema
  };
}

module.exports = { collectSchemaFiles, mergeFolderSchemas };