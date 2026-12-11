const vscode = require("vscode");
const {
  KesEditorProvider,
  openExistingFileInVisualizer,
  openFolderInVisualizer,
  convertActiveFileToKes
} = require("./src/vscode/editorProvider");

function activate(context) {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      "kes.schemaViewer",
      new KesEditorProvider(context),
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false
      }
    ),
    vscode.commands.registerCommand("kes.openInVisualizer", (uri) =>
      openExistingFileInVisualizer(context, uri, false)
    ),
    vscode.commands.registerCommand("kes.openReadOnly", (uri) =>
      openExistingFileInVisualizer(context, uri, true)
    ),
    vscode.commands.registerCommand("kes.openFolderVisualizer", (uri) =>
      openFolderInVisualizer(context, uri)
    ),
    vscode.commands.registerCommand("kes.convertToKes", (uri) =>
      convertActiveFileToKes(uri)
    )
  );
}

function deactivate() {}

module.exports = { activate, deactivate };