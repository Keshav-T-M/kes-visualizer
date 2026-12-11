const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const {
  parseKesContent,
  computeSchemaDiff,
  convertSourceToKes,
  appendSnippetBeforeLayout,
  insertColumnIntoKes
} = require("../core/parser");
const {
  upsertLayoutComment,
  readSidecarLayout,
  writeSidecarLayout,
  extractSavedLayout,
  recoverLayout,
  computeLayoutDiff
} = require("../core/layout");
const { analyzeEffectivePermissions } = require("../core/security");
const {
  supabaseTypesToKes,
  compareSchemaWithTsTypes,
  compareSchemaWithOrm
} = require("../core/drift");
const { generatePrReviewMarkdown } = require("../core/prReview");
const { generateMarkdownDocs, generateHtmlDataDictionary } = require("../core/docs");
const { analyzeQueryImpact, scanWorkspaceReferences } = require("../core/impact");
const {
  addForeignKeyConstraint,
  renameTableInSource,
  deleteTableFromSource,
  renameColumnInSource,
  deleteColumnFromSource
} = require("../core/editorOps");
const {
  generatePhasedNotNull,
  generateSafeEnumMigration,
  generateStagedConstraint,
  generateBatchedBackfill,
  generatePostgrestQueries,
  generateSchemaTests
} = require("../core/migrationGen");
const { compareEnvironmentSnapshots } = require("../core/envCompare");
const { verifyMigrationInSandbox } = require("../core/sandbox");

function execGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

async function replaceDocumentText(document, newText) {
  const currentText = document.getText();
  if (newText === currentText) return;
  const edit = new vscode.WorkspaceEdit();
  const fullRange = new vscode.Range(
    document.positionAt(0),
    document.positionAt(currentText.length)
  );
  edit.replace(document.uri, fullRange, newText);
  await vscode.workspace.applyEdit(edit);
  await document.save();
}

function attachMessageRouter(document, webview, session, onRefresh) {
  let lastTsDrift = null;
  const envSnapshots = { dev: null, staging: null, prod: null };

  return webview.onDidReceiveMessage(async (msg) => {
    const isReadOnly = Boolean(session.readOnly);
    const isExistingSource = session.sourceMode === "existing";

    const getCurrentSchema = () =>
      parseKesContent(document.getText(), path.basename(document.fileName), {
        allowAutoDetect: isExistingSource
      });

    const guardWritable = (label) => {
      if (!isReadOnly) return true;
      webview.postMessage({ type: "toast", text: `Read-Only Mode: ${label} is disabled.`, isError: true });
      return false;
    };

    if (msg.type === "ready") {
      onRefresh();
    } else if (msg.type === "openSource") {
      if (session.isFolder) {
        const previewDoc = await vscode.workspace.openTextDocument({
          content: document.getText(),
          language: "kes"
        });
        await vscode.window.showTextDocument(previewDoc, { viewColumn: vscode.ViewColumn.Beside });
      } else if (isExistingSource) {
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside });
      } else {
        await vscode.commands.executeCommand("vscode.openWith", document.uri, "default", vscode.ViewColumn.Beside);
      }
    } else if (msg.type === "analyzePermissions") {
      const parsed = getCurrentSchema();
      if (parsed.error) return webview.postMessage({ type: "permissionAnalysisResult", payload: { error: parsed.error } });
      const report = analyzeEffectivePermissions(parsed, {
        tableId: msg.tableId,
        role: msg.role,
        operation: msg.operation,
        assumeSupabaseDefaults: msg.assumeSupabaseDefaults
      });
      webview.postMessage({ type: "permissionAnalysisResult", payload: report });
    }
    // --- Pillar 7A: Migration Sandbox & Multi-Environment Snapshot Comparison ---
    else if (msg.type === "verifyMigrationSandbox") {
      const report = await verifyMigrationInSandbox({
        baseSql: document.getText(),
        migrationSql: msg.migrationSql || "",
        fileName: path.basename(document.fileName),
        allowAutoDetect: isExistingSource,
        mode: msg.mode || "static",
        connectionUrl: msg.connectionUrl || "",
        sampleDataSql: msg.sampleDataSql || ""
      });
      webview.postMessage({ type: "sandboxVerifyResult", payload: report });
    } else if (msg.type === "assignEnvSnapshot") {
      const slot = msg.slot;
      if (!["dev", "staging", "prod"].includes(slot)) return;

      let fileName = "";
      let rawText = "";
      if (msg.useCurrent) {
        fileName = path.basename(document.fileName);
        rawText = document.getText();
      } else {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          defaultUri: vscode.Uri.file(path.dirname(document.uri.fsPath)),
          filters: { "Schema Snapshots": ["kes", "sql", "prisma", "ts", "py"] },
          openLabel: `Load ${slot.toUpperCase()} Snapshot`
        });
        if (!picked || !picked[0]) return;
        fileName = path.basename(picked[0].fsPath);
        rawText = fs.readFileSync(picked[0].fsPath, "utf8");
      }

      const parsed = parseKesContent(rawText, fileName, { allowAutoDetect: true });
      if (parsed.error) {
        return webview.postMessage({ type: "toast", text: `${slot.toUpperCase()} snapshot error: ${parsed.error}`, isError: true });
      }
      envSnapshots[slot] = { file: fileName, tableCount: parsed.tables.length, schema: parsed };
      webview.postMessage({
        type: "envSnapshotsState",
        payload: {
          dev: envSnapshots.dev ? { file: envSnapshots.dev.file, tableCount: envSnapshots.dev.tableCount } : null,
          staging: envSnapshots.staging ? { file: envSnapshots.staging.file, tableCount: envSnapshots.staging.tableCount } : null,
          prod: envSnapshots.prod ? { file: envSnapshots.prod.file, tableCount: envSnapshots.prod.tableCount } : null
        }
      });
    } else if (msg.type === "compareEnvironments") {
      const labels = { dev: "Development", staging: "Staging", prod: "Production" };
      const a = envSnapshots[msg.sourceSlot];
      const b = envSnapshots[msg.targetSlot];
      if (!a || !b) {
        return webview.postMessage({
          type: "envCompareResult",
          payload: { error: `Load both ${labels[msg.sourceSlot] || msg.sourceSlot} and ${labels[msg.targetSlot] || msg.targetSlot} snapshots first.` }
        });
      }
      const report = compareEnvironmentSnapshots(
        { name: labels[msg.sourceSlot], schema: a.schema },
        { name: labels[msg.targetSlot], schema: b.schema }
      );
      webview.postMessage({ type: "envCompareResult", payload: report });
    }
    // --- Pillar 6 ---
    else if (msg.type === "generatePillar6") {
      const schema = getCurrentSchema();
      if (schema.error) {
        return webview.postMessage({ type: "pillar6Result", payload: { target: msg.target, error: schema.error } });
      }
      const opts = msg.opts || {};
      let res;
      if (msg.kind === "not_null") res = generatePhasedNotNull(schema, opts);
      else if (msg.kind === "enum") res = generateSafeEnumMigration(schema, opts);
      else if (msg.kind === "staged_constraint") res = generateStagedConstraint(schema, opts);
      else if (msg.kind === "backfill") res = generateBatchedBackfill(schema, opts);
      else if (msg.kind === "postgrest") res = generatePostgrestQueries(schema, opts);
      else if (msg.kind === "tests") res = generateSchemaTests(schema, opts);
      else res = { error: `Unknown generator kind '${msg.kind}'.` };

      webview.postMessage({ type: "pillar6Result", payload: { target: msg.target, kind: msg.kind, ...res } });
    }
    // --- Pillar 5A Two-Way Visual Editing ---
    else if (msg.type === "addForeignKey") {
      if (!guardWritable("adding a foreign key")) return;
      try {
        const updated = addForeignKeyConstraint(document.getText(), msg.dialect, msg);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Added FK: ${msg.fromTable}.${msg.fromCol} → ${msg.toTable}.${msg.toCol}` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Add FK failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "renameTable") {
      if (!guardWritable("renaming a table")) return;
      try {
        const updated = renameTableInSource(document.getText(), msg.dialect, msg.oldTableId, msg.newName);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Renamed table '${msg.oldTableId}' → '${msg.newName}'.` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Rename failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "deleteTable") {
      if (!guardWritable("deleting a table")) return;
      try {
        const updated = deleteTableFromSource(document.getText(), msg.dialect, msg.tableId);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Deleted table '${msg.tableId}'.` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Delete failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "renameColumn") {
      if (!guardWritable("renaming a column")) return;
      try {
        const updated = renameColumnInSource(document.getText(), msg.dialect, msg.tableId, msg.oldCol, msg.newCol);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Renamed '${msg.tableId}.${msg.oldCol}' → '${msg.newCol}'.` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Rename column failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "deleteColumn") {
      if (!guardWritable("deleting a column")) return;
      try {
        const updated = deleteColumnFromSource(document.getText(), msg.dialect, msg.tableId, msg.colName);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Deleted column '${msg.tableId}.${msg.colName}'.` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Delete column failed: ${err.message}`, isError: true });
      }
    }
    // --- Pillar 3 ---
    else if (msg.type === "pickTsTypesForDrift") {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        defaultUri: vscode.Uri.file(path.dirname(document.uri.fsPath)),
        filters: { "TypeScript Types": ["ts", "d.ts"] },
        openLabel: "Compare database.types.ts"
      });
      if (!picked || !picked[0]) return;
      const tsText = fs.readFileSync(picked[0].fsPath, "utf8");
      const schema = getCurrentSchema();
      if (schema.error) return webview.postMessage({ type: "tsDriftResult", payload: { error: schema.error } });
      const drift = compareSchemaWithTsTypes(schema, tsText);
      drift.file = path.basename(picked[0].fsPath);
      lastTsDrift = drift;
      webview.postMessage({ type: "tsDriftResult", payload: drift });
    } else if (msg.type === "compareTsTypesText") {
      const schema = getCurrentSchema();
      if (schema.error) return webview.postMessage({ type: "tsDriftResult", payload: { error: schema.error } });
      const drift = compareSchemaWithTsTypes(schema, msg.tsText || "");
      drift.file = "pasted database.types.ts";
      lastTsDrift = drift;
      webview.postMessage({ type: "tsDriftResult", payload: drift });
    } else if (msg.type === "importSupabaseTypes") {
      try {
        const kesContent = supabaseTypesToKes(msg.tsText || "");
        if (msg.replaceCurrent) {
          if (!guardWritable("replacing current file")) return;
          await replaceDocumentText(document, kesContent);
          webview.postMessage({ type: "toast", text: "Imported Supabase database.types.ts into current file." });
        } else {
          const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), "supabase_types.kes"));
          const saveUri = await vscode.window.showSaveDialog({ defaultUri, filters: { "KES Schema": ["kes"] } });
          if (!saveUri) return;
          fs.writeFileSync(saveUri.fsPath, kesContent, "utf8");
          await vscode.commands.executeCommand("vscode.openWith", saveUri, "kes.schemaViewer");
        }
      } catch (err) {
        webview.postMessage({ type: "toast", text: `TS Import failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "pickOrmForDrift") {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        defaultUri: vscode.Uri.file(path.dirname(document.uri.fsPath)),
        filters: { "ORM / Schema Files": ["prisma", "ts", "py", "kes", "sql"] },
        openLabel: "Compare ORM File"
      });
      if (!picked || !picked[0]) return;
      const baseSchema = getCurrentSchema();
      if (baseSchema.error) return webview.postMessage({ type: "ormDriftResult", payload: { error: baseSchema.error } });
      const ormText = fs.readFileSync(picked[0].fsPath, "utf8");
      const ormSchema = parseKesContent(ormText, path.basename(picked[0].fsPath), { allowAutoDetect: true });
      if (ormSchema.error) return webview.postMessage({ type: "ormDriftResult", payload: { error: ormSchema.error } });
      const report = compareSchemaWithOrm(baseSchema, ormSchema);
      webview.postMessage({ type: "ormDriftResult", payload: report });
    } else if (msg.type === "generatePrReview") {
      const schema = getCurrentSchema();
      if (schema.error) return webview.postMessage({ type: "prReviewResult", payload: { error: schema.error } });
      let diff = null, gitNote = "";
      if (!session.isFolder) {
        try {
          const fsPath = document.uri.fsPath;
          const repoRoot = (await execGit(["rev-parse", "--show-toplevel"], path.dirname(fsPath))).trim();
          const relPath = path.relative(repoRoot, fsPath).replace(/\\/g, "/");
          const prevContent = await execGit(["show", `HEAD:${relPath}`], repoRoot);
          const oldSchema = parseKesContent(prevContent, path.basename(fsPath), { allowAutoDetect: isExistingSource });
          if (!oldSchema.error) diff = computeSchemaDiff(oldSchema, schema);
        } catch {
          gitNote = "_Not committed in Git HEAD yet — reviewing full current schema._";
        }
      } else {
        gitNote = "_Merged folder view — reviewing combined schema snapshot._";
      }
      const markdown = generatePrReviewMarkdown({ schema, diff, tsDrift: lastTsDrift, gitNote });
      webview.postMessage({ type: "prReviewResult", payload: { markdown } });
    } else if (msg.type === "generateDocs") {
      const schema = getCurrentSchema();
      if (schema.error) return webview.postMessage({ type: "toast", text: schema.error, isError: true });
      const fmt = msg.format === "html" ? "html" : "md";
      const content = fmt === "html" ? generateHtmlDataDictionary(schema) : generateMarkdownDocs(schema);
      if (msg.saveToFile) {
        const baseName = path.basename(document.fileName, path.extname(document.fileName));
        const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${baseName}_dictionary.${fmt}`));
        const saveUri = await vscode.window.showSaveDialog({
          defaultUri,
          filters: fmt === "html" ? { "HTML Data Dictionary": ["html"] } : { "Markdown Docs": ["md"] }
        });
        if (!saveUri) return;
        fs.writeFileSync(saveUri.fsPath, content, "utf8");
        webview.postMessage({ type: "toast", text: `Saved ${path.basename(saveUri.fsPath)}` });
      } else {
        webview.postMessage({ type: "docsResult", payload: { format: fmt, content } });
      }
    } else if (msg.type === "analyzeQueryImpact") {
      const schema = getCurrentSchema();
      if (schema.error) return webview.postMessage({ type: "queryImpactResult", payload: { error: schema.error } });
      const impact = analyzeQueryImpact(schema, msg.query || "");
      webview.postMessage({ type: "queryImpactResult", payload: impact });
    } else if (msg.type === "scanRenameImpact") {
      const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || path.dirname(document.uri.fsPath);
      const matches = scanWorkspaceReferences(wsFolder, msg.tableName, msg.columnName);
      webview.postMessage({
        type: "renameImpactResult",
        payload: { tableName: msg.tableName, columnName: msg.columnName, root: path.basename(wsFolder), matches }
      });
    }
    // --- Existing Pillar 1 & Core Routes ---
    else if (msg.type === "saveLayout") {
      try {
        if (isExistingSource) {
          const savedPath = writeSidecarLayout(document.uri.fsPath, msg.layout || {});
          session.sidecarActive = true;
          webview.postMessage({ type: "toast", text: `Saved layout to sidecar ${path.basename(savedPath)} (original source untouched).` });
          onRefresh();
        } else {
          const updated = upsertLayoutComment(document.getText(), msg.dialect || "postgres", msg.layout || {});
          await replaceDocumentText(document, updated);
          webview.postMessage({ type: "toast", text: "Deterministic layout & Work Areas saved inside .kes file." });
        }
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Save failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "appendSnippet") {
      if (!guardWritable("source edits")) return;
      try {
        const updated = appendSnippetBeforeLayout(document.getText(), msg.snippet);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: msg.toast || "Updated source file." });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Update failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "addColumnToTable") {
      if (!guardWritable("adding columns")) return;
      try {
        const updated = insertColumnIntoKes(document.getText(), msg.dialect, msg.tableId, msg.colDef);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Added column to '${msg.tableId}'.` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Add column failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "convertToKes") {
      const base = path.basename(document.fileName, path.extname(document.fileName));
      const kesContent = convertSourceToKes(document.getText(), path.basename(document.fileName));
      const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${base}.kes`));
      const saveUri = await vscode.window.showSaveDialog({ defaultUri, filters: { "KES Schema": ["kes"] }, title: "Save Native .kes Copy" });
      if (!saveUri) return;
      fs.writeFileSync(saveUri.fsPath, kesContent, "utf8");
      await vscode.commands.executeCommand("vscode.openWith", saveUri, "kes.schemaViewer");
    } else if (msg.type === "requestLayoutDiff") {
      try {
        const fsPath = document.uri.fsPath;
        const currentLayout = isExistingSource ? readSidecarLayout(fsPath) || {} : extractSavedLayout(document.getText()) || {};
        const recovery = isExistingSource ? { found: Boolean(readSidecarLayout(fsPath)), valid: true } : recoverLayout(document.getText());
        let oldLayout = {}, gitNote = "";
        try {
          const repoRoot = (await execGit(["rev-parse", "--show-toplevel"], path.dirname(fsPath))).trim();
          const targetPath = isExistingSource ? `${fsPath}.kes.json` : fsPath;
          const relPath = path.relative(repoRoot, targetPath).replace(/\\/g, "/");
          const prevText = await execGit(["show", `HEAD:${relPath}`], repoRoot);
          oldLayout = isExistingSource ? JSON.parse(prevText) : extractSavedLayout(prevText) || {};
        } catch {
          gitNote = "No committed Git HEAD layout found; showing current saved layout state.";
        }
        const diff = computeLayoutDiff(oldLayout, currentLayout);
        webview.postMessage({ type: "layoutDiffResult", payload: { diff, recovery, gitNote } });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Layout diff failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "createKesFile") {
      const defaultName = msg.suggestedName || "imported_schema.kes";
      const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), defaultName));
      const saveUri = await vscode.window.showSaveDialog({ defaultUri, filters: { "KES Schema": ["kes"] } });
      if (!saveUri) return;
      fs.writeFileSync(saveUri.fsPath, msg.content, "utf8");
      await vscode.commands.executeCommand("vscode.openWith", saveUri, "kes.schemaViewer");
    } else if (msg.type === "replaceWithKes") {
      if (!guardWritable("replacing current file")) return;
      await replaceDocumentText(document, msg.content);
      webview.postMessage({ type: "toast", text: "Imported schema into current file." });
    } else if (msg.type === "requestGitDiff") {
      if (session.isFolder) {
        return webview.postMessage({
          type: "gitDiffResult",
          payload: { error: "Git Diff applies to individual files. Use Sandbox & Envs to compare merged snapshots." }
        });
      }
      try {
        const fsPath = document.uri.fsPath;
        const repoRoot = (await execGit(["rev-parse", "--show-toplevel"], path.dirname(fsPath))).trim();
        const relPath = path.relative(repoRoot, fsPath).replace(/\\/g, "/");
        const prevContent = await execGit(["show", `HEAD:${relPath}`], repoRoot);
        const parseOpts = { allowAutoDetect: isExistingSource };
        const oldSchema = parseKesContent(prevContent, path.basename(fsPath), parseOpts);
        const newSchema = parseKesContent(document.getText(), path.basename(fsPath), parseOpts);
        if (oldSchema.error || newSchema.error) throw new Error(oldSchema.error || newSchema.error);
        const diff = computeSchemaDiff(oldSchema, newSchema);
        webview.postMessage({ type: "gitDiffResult", payload: diff });
      } catch (err) {
        webview.postMessage({ type: "gitDiffResult", payload: { error: "Git diff unavailable (commit this file in Git first). " + err.message.split("\n")[0] } });
      }
    } else if (msg.type === "exportFile") {
      const baseName = path.basename(document.fileName, path.extname(document.fileName));
      const filterMap = {
        svg: { "SVG Vector Image": ["svg"] },
        png: { "PNG Image": ["png"] },
        mmd: { "Mermaid Diagram": ["mmd", "md"] },
        sql: { "SQL Script": ["sql"] },
        ts: { "TypeScript": ["ts"] },
        md: { "Markdown": ["md"] },
        html: { "HTML Document": ["html"] }
      };
      const ext = msg.format || "svg";
      const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${baseName}.${ext}`));
      const saveUri = await vscode.window.showSaveDialog({ defaultUri, filters: filterMap[ext] || { "All Files": ["*"] } });
      if (!saveUri) return;
      if (ext === "png") fs.writeFileSync(saveUri.fsPath, Buffer.from(msg.content, "base64"));
      else fs.writeFileSync(saveUri.fsPath, msg.content, "utf8");
      webview.postMessage({ type: "toast", text: `Exported ${path.basename(saveUri.fsPath)}` });
    } else if (msg.type === "copyClipboard") {
      await vscode.env.clipboard.writeText(msg.text || "");
      webview.postMessage({ type: "toast", text: msg.label || "Copied to clipboard." });
    }
  });
}

module.exports = { attachMessageRouter, execGit };