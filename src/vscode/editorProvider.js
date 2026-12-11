const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { parseKesContent, convertSourceToKes } = require("../core/parser");
const { readSidecarLayout } = require("../core/layout");
const { mergeFolderSchemas } = require("../core/folderMerge");
const { attachMessageRouter } = require("./messageRouter");

function getNonce() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

function buildWebviewHtml(extensionUri, webview) {
  const htmlPath = path.join(extensionUri.fsPath, "webview", "index.html");
  const html = fs.readFileSync(htmlPath, "utf8");

  const uriOf = (...parts) =>
    webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts)).toString();

  return html
    .replace(/{{CSP_SOURCE}}/g, webview.cspSource)
    .replace(/{{NONCE}}/g, getNonce())
    .replace(/{{STYLE_URI}}/g, uriOf("webview", "style.css"))
    .replace(/{{PILLAR1_CSS_URI}}/g, uriOf("webview", "pillar1.css"))
    .replace(/{{PILLAR2_CSS_URI}}/g, uriOf("webview", "pillar2.css"))
    .replace(/{{PILLAR3_CSS_URI}}/g, uriOf("webview", "pillar3.css"))
    .replace(/{{PILLAR4_CSS_URI}}/g, uriOf("webview", "pillar4.css"))
    .replace(/{{PILLAR5_CSS_URI}}/g, uriOf("webview", "pillar5.css"))
    .replace(/{{GEN_URI}}/g, uriOf("webview", "generators.js"))
    .replace(/{{SCRIPT_URI}}/g, uriOf("webview", "app.js"))
    .replace(/{{PILLAR1_JS_URI}}/g, uriOf("webview", "pillar1Ui.js"))
    .replace(/{{PILLAR2_JS_URI}}/g, uriOf("webview", "pillar2Ui.js"))
    .replace(/{{PILLAR3_JS_URI}}/g, uriOf("webview", "pillar3Ui.js"))
    .replace(/{{PILLAR4_JS_URI}}/g, uriOf("webview", "pillar4Ui.js"))
    .replace(/{{PILLAR5_CANVAS_JS_URI}}/g, uriOf("webview", "pillar5Canvas.js"))
    .replace(/{{PILLAR5_EDIT_JS_URI}}/g, uriOf("webview", "pillar5Edit.js"))
    .replace(/{{PILLAR6_JS_URI}}/g, uriOf("webview", "pillar6Ui.js"))
    .replace(/{{PILLAR7_JS_URI}}/g, uriOf("webview", "pillar7Ui.js"));
}

function bindDocumentToWebview(extensionUri, document, webviewPanel, session) {
  const webview = webviewPanel.webview;
  webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, "webview")]
  };
  webview.html = buildWebviewHtml(extensionUri, webview);

  const pushUpdate = () => {
    const fileName = path.basename(document.fileName);
    const sidecarLayout = session.sourceMode === "existing" ? readSidecarLayout(document.uri.fsPath) : null;
    if (sidecarLayout) session.sidecarActive = true;

    const parsed = parseKesContent(document.getText(), fileName, {
      allowAutoDetect: session.sourceMode === "existing",
      sourceMode: session.sourceMode,
      readOnly: session.readOnly,
      sidecarActive: session.sidecarActive,
      sidecarLayout
    });
    webview.postMessage({ type: "schemaUpdate", payload: parsed });
  };

  const msgSub = attachMessageRouter(document, webview, session, pushUpdate);
  const changeSub = vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.document.uri.toString() === document.uri.toString()) pushUpdate();
  });

  webviewPanel.onDidDispose(() => {
    msgSub.dispose();
    changeSub.dispose();
  });
}

class KesEditorProvider {
  constructor(context) {
    this.context = context;
  }

  async resolveCustomTextEditor(document, webviewPanel) {
    bindDocumentToWebview(this.context.extensionUri, document, webviewPanel, {
      sourceMode: "native",
      readOnly: false,
      sidecarActive: false
    });
  }
}

async function resolveTargetDocument(resourceUri) {
  if (resourceUri instanceof vscode.Uri) return vscode.workspace.openTextDocument(resourceUri);
  const active = vscode.window.activeTextEditor?.document;
  if (active) return active;
  vscode.window.showWarningMessage("Open a .sql, .prisma, Drizzle .ts, SQLAlchemy .py, or .kes file first.");
  return null;
}

async function openExistingFileInVisualizer(context, resourceUri, readOnly = false) {
  const document = await resolveTargetDocument(resourceUri);
  if (!document) return;
  const fileName = path.basename(document.fileName);
  const panel = vscode.window.createWebviewPanel(
    "kes.existingViewer",
    `KES: ${fileName}${readOnly ? " (Read-Only)" : ""}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  bindDocumentToWebview(context.extensionUri, document, panel, {
    sourceMode: path.extname(fileName).toLowerCase() === ".kes" ? "native" : "existing",
    readOnly,
    sidecarActive: false
  });
}

async function openFolderInVisualizer(context, resourceUri) {
  let folderUri = resourceUri instanceof vscode.Uri ? resourceUri : null;
  if (!folderUri) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Visualize Folder Schemas"
    });
    if (!picked || !picked[0]) return;
    folderUri = picked[0];
  }

  const folderPath = folderUri.fsPath;
  const folderName = path.basename(folderPath);
  const virtualPath = path.join(folderPath, `${folderName}_merged.sql`);

  const panel = vscode.window.createWebviewPanel(
    "kes.folderViewer",
    `KES Folder: ${folderName}/ (Read-Only)`,
    vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  const webview = panel.webview;
  webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "webview")]
  };
  webview.html = buildWebviewHtml(context.extensionUri, webview);

  let latestMergedText = "";
  const virtualDoc = {
    fileName: virtualPath,
    uri: vscode.Uri.file(virtualPath),
    getText: () => latestMergedText
  };

  const session = {
    sourceMode: "existing",
    readOnly: true,
    isFolder: true,
    sidecarActive: false
  };

  const pushFolderUpdate = () => {
    const sidecarLayout = readSidecarLayout(virtualPath);
    session.sidecarActive = Boolean(sidecarLayout);
    const merged = mergeFolderSchemas(folderPath, { sidecarLayout });
    if (merged.error) {
      latestMergedText = merged.mergedText || "";
      webview.postMessage({ type: "schemaUpdate", payload: { error: merged.error } });
      return;
    }
    latestMergedText = merged.mergedText;
    webview.postMessage({ type: "schemaUpdate", payload: merged.schema });
  };

  const msgSub = attachMessageRouter(virtualDoc, webview, session, pushFolderUpdate);
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(folderPath, "**/*.{sql,kes}")
  );
  const wCreate = watcher.onDidCreate(pushFolderUpdate);
  const wChange = watcher.onDidChange(pushFolderUpdate);
  const wDelete = watcher.onDidDelete(pushFolderUpdate);

  panel.onDidDispose(() => {
    msgSub.dispose();
    wCreate.dispose();
    wChange.dispose();
    wDelete.dispose();
    watcher.dispose();
  });
}

async function convertActiveFileToKes(resourceUri) {
  const document = await resolveTargetDocument(resourceUri);
  if (!document) return;
  const fileName = path.basename(document.fileName);
  const base = path.basename(fileName, path.extname(fileName));
  const kesText = convertSourceToKes(document.getText(), fileName);

  const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), `${base}.kes`));
  const saveUri = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { "KES Schema": ["kes"] },
    title: "Save Native .kes Copy (Original File Preserved)"
  });
  if (!saveUri) return;

  fs.writeFileSync(saveUri.fsPath, kesText, "utf8");
  await vscode.commands.executeCommand("vscode.openWith", saveUri, "kes.schemaViewer");
}

module.exports = {
  KesEditorProvider,
  openExistingFileInVisualizer,
  openFolderInVisualizer,
  convertActiveFileToKes
};