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
  return webview.onDidReceiveMessage(async (msg) => {
    const isReadOnly = Boolean(session.readOnly);
    const isExistingSource = session.sourceMode === "existing";

    if (msg.type === "ready") {
      onRefresh();
    } else if (msg.type === "openSource") {
      if (isExistingSource) {
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside });
      } else {
        await vscode.commands.executeCommand(
          "vscode.openWith",
          document.uri,
          "default",
          vscode.ViewColumn.Beside
        );
      }
    } else if (msg.type === "analyzePermissions") {
      const parsed = parseKesContent(document.getText(), path.basename(document.fileName), {
        allowAutoDetect: isExistingSource
      });
      if (parsed.error) {
        return webview.postMessage({ type: "permissionAnalysisResult", payload: { error: parsed.error } });
      }
      const report = analyzeEffectivePermissions(parsed, {
        tableId: msg.tableId,
        role: msg.role,
        operation: msg.operation,
        assumeSupabaseDefaults: msg.assumeSupabaseDefaults
      });
      webview.postMessage({ type: "permissionAnalysisResult", payload: report });
    } else if (msg.type === "saveLayout") {
      try {
        if (isExistingSource) {
          const savedPath = writeSidecarLayout(document.uri.fsPath, msg.layout || {});
          session.sidecarActive = true;
          webview.postMessage({
            type: "toast",
            text: `Saved layout to sidecar ${path.basename(savedPath)} (original source untouched).`
          });
          onRefresh();
        } else {
          const updated = upsertLayoutComment(
            document.getText(),
            msg.dialect || "postgres",
            msg.layout || {}
          );
          await replaceDocumentText(document, updated);
          webview.postMessage({
            type: "toast",
            text: "Deterministic layout saved inside .kes file."
          });
        }
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Save failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "appendSnippet") {
      if (isReadOnly) {
        return webview.postMessage({
          type: "toast",
          text: "Read-Only Mode: source file edits are disabled. Convert to .kes or open in edit mode.",
          isError: true
        });
      }
      try {
        const updated = appendSnippetBeforeLayout(document.getText(), msg.snippet);
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: msg.toast || "Updated source file." });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Update failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "addColumnToTable") {
      if (isReadOnly) {
        return webview.postMessage({
          type: "toast",
          text: "Read-Only Mode: adding columns to the original file is disabled.",
          isError: true
        });
      }
      try {
        const updated = insertColumnIntoKes(
          document.getText(),
          msg.dialect,
          msg.tableId,
          msg.colDef
        );
        await replaceDocumentText(document, updated);
        webview.postMessage({ type: "toast", text: `Added column to '${msg.tableId}'.` });
      } catch (err) {
        webview.postMessage({ type: "toast", text: `Add column failed: ${err.message}`, isError: true });
      }
    } else if (msg.type === "convertToKes") {
      const base = path.basename(document.fileName, path.extname(document.fileName));
      const kesContent = convertSourceToKes(document.getText(), path.basename(document.fileName));
      const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${base}.kes`));
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { "KES Schema": ["kes"] },
        title: "Save Native .kes Copy (Original File Preserved)"
      });
      if (!saveUri) return;
      fs.writeFileSync(saveUri.fsPath, kesContent, "utf8");
      await vscode.commands.executeCommand("vscode.openWith", saveUri, "kes.schemaViewer");
    } else if (msg.type === "requestLayoutDiff") {
      try {
        const fsPath = document.uri.fsPath;
        const currentLayout = isExistingSource
          ? readSidecarLayout(fsPath) || {}
          : extractSavedLayout(document.getText()) || {};
        const recovery = isExistingSource
          ? { found: Boolean(readSidecarLayout(fsPath)), valid: true }
          : recoverLayout(document.getText());

        let oldLayout = {};
        let gitNote = "";
        try {
          const dir = path.dirname(fsPath);
          const repoRoot = (await execGit(["rev-parse", "--show-toplevel"], dir)).trim();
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
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { "KES Schema": ["kes"] }
      });
      if (!saveUri) return;
      fs.writeFileSync(saveUri.fsPath, msg.content, "utf8");
      await vscode.commands.executeCommand("vscode.openWith", saveUri, "kes.schemaViewer");
    } else if (msg.type === "replaceWithKes") {
      if (isReadOnly) {
        return webview.postMessage({
          type: "toast",
          text: "Read-Only Mode: use 'Save as New .kes' instead.",
          isError: true
        });
      }
      await replaceDocumentText(document, msg.content);
      webview.postMessage({ type: "toast", text: "Imported schema into current file." });
    } else if (msg.type === "requestGitDiff") {
      try {
        const fsPath = document.uri.fsPath;
        const dir = path.dirname(fsPath);
        const repoRoot = (await execGit(["rev-parse", "--show-toplevel"], dir)).trim();
        const relPath = path.relative(repoRoot, fsPath).replace(/\\/g, "/");
        const prevContent = await execGit(["show", `HEAD:${relPath}`], repoRoot);

        const parseOpts = { allowAutoDetect: isExistingSource };
        const oldSchema = parseKesContent(prevContent, path.basename(fsPath), parseOpts);
        const newSchema = parseKesContent(document.getText(), path.basename(fsPath), parseOpts);
        if (oldSchema.error || newSchema.error) {
          throw new Error(oldSchema.error || newSchema.error);
        }

        const diff = computeSchemaDiff(oldSchema, newSchema);
        webview.postMessage({ type: "gitDiffResult", payload: diff });
      } catch (err) {
        webview.postMessage({
          type: "gitDiffResult",
          payload: {
            error: "Git diff unavailable (commit this file in Git first). " + err.message.split("\n")[0]
          }
        });
      }
    } else if (msg.type === "exportFile") {
      const baseName = path.basename(document.fileName, path.extname(document.fileName));
      const filterMap = {
        svg: { "SVG Vector Image": ["svg"] },
        png: { "PNG Image": ["png"] },
        mmd: { "Mermaid Diagram": ["mmd", "md"] },
        sql: { "SQL Migration": ["sql"] }
      };
      const ext = msg.format || "svg";
      const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${baseName}.${ext}`));
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: filterMap[ext] || { "All Files": ["*"] }
      });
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