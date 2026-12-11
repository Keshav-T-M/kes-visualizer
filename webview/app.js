const vscode = acquireVsCodeApi();
const G = window.KesGenerators;

const fileTitle = document.getElementById("fileTitle");
const dialectBadge = document.getElementById("dialectBadge");
const statsEl = document.getElementById("stats");
const searchInput = document.getElementById("searchInput");
const btnZoomOut = document.getElementById("btnZoomOut");
const btnZoomReset = document.getElementById("btnZoomReset");
const btnZoomIn = document.getElementById("btnZoomIn");
const btnFit = document.getElementById("btnFit");
const alignSelect = document.getElementById("alignSelect");
const btnSnap = document.getElementById("btnSnap");
const btnLockAll = document.getElementById("btnLockAll");
const btnFocus = document.getElementById("btnFocus");
const btnOrphans = document.getElementById("btnOrphans");
const rlsRoleSelect = document.getElementById("rlsRoleSelect");
const btnQueryStudio = document.getElementById("btnQueryStudio");
const btnJoinMode = document.getElementById("btnJoinMode");
const btnAddTable = document.getElementById("btnAddTable");
const btnAddNote = document.getElementById("btnAddNote");
const btnImportDb = document.getElementById("btnImportDb");
const btnHealth = document.getElementById("btnHealth");
const btnGitDiff = document.getElementById("btnGitDiff");
const btnSaveLayout = document.getElementById("btnSaveLayout");
const exportSelect = document.getElementById("exportSelect");

const modeBanner = document.getElementById("modeBanner");
const modeBannerText = document.getElementById("modeBannerText");
const btnOpenMigration = document.getElementById("btnOpenMigration");
const btnClearMode = document.getElementById("btnClearMode");

const viewport = document.getElementById("viewport");
const world = document.getElementById("world");
const schemaLayer = document.getElementById("schemaLayer");
const edgeLayer = document.getElementById("edgeLayer");
const nodeLayer = document.getElementById("nodeLayer");
const noteLayer = document.getElementById("noteLayer");
const labelLayer = document.getElementById("labelLayer");

const healthPanel = document.getElementById("healthPanel");
const healthList = document.getElementById("healthList");
const queryModal = document.getElementById("queryModal");
const importModal = document.getElementById("importModal");
const addModal = document.getElementById("addModal");
const addModalTitle = document.getElementById("addModalTitle");
const addModalBody = document.getElementById("addModalBody");
const codeModal = document.getElementById("codeModal");
const codeModalTitle = document.getElementById("codeModalTitle");
const codeModalRisks = document.getElementById("codeModalRisks");
const codeModalBody = document.getElementById("codeModalBody");
const btnSaveCodeSql = document.getElementById("btnSaveCodeSql");

const minimap = document.getElementById("minimap");
const minimapCtx = minimap.getContext("2d");
const toastEl = document.getElementById("toast");
const errorOverlay = document.getElementById("errorOverlay");

const GRID_SIZE = 20;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const SCHEMA_COLORS = ["#38bdf8", "#a855f7", "#22c55e", "#f59e0b", "#ec4899", "#14b8a6"];
const TABLE_PALETTE = ["", "#0369a1", "#6d28d9", "#15803d", "#b45309", "#be123c", "#0f766e"];

let currentData = null;
let cardMap = new Map();
const savedPositions = new Map();
const lockedTables = new Set();
const tableColors = new Map();
let stickyNotes = [];

let zoom = 1;
let panX = 0;
let panY = 0;
let snapToGrid = false;
let globalLocked = false;
let firstRender = true;
let loadedFileLayoutOnce = false;

let focusMode = false;
let focusedTable = null;
let orphanMode = false;
let rlsSimRole = "";
let joinMode = false;
let joinSelection = [];
let blastState = null;
let gitDiffState = null;
let activeDrag = null;
let minimapBounds = null;
let toastTimer = null;
let addModalHandler = null;
let seedMode = "seed";

// --- Toolbar & Modal Events ---
document.getElementById("btnEditSql").addEventListener("click", () => {
  vscode.postMessage({ type: "openSource" });
});

btnZoomIn.addEventListener("click", () => zoomAtCenter(zoom * 1.15));
btnZoomOut.addEventListener("click", () => zoomAtCenter(zoom / 1.15));
btnZoomReset.addEventListener("click", () => zoomAtCenter(1));
btnFit.addEventListener("click", fitToView);

btnSnap.addEventListener("click", () => {
  snapToGrid = !snapToGrid;
  btnSnap.classList.toggle("active", snapToGrid);
  btnSnap.textContent = snapToGrid ? "Snap: ON" : "Snap";
});

btnLockAll.addEventListener("click", () => {
  globalLocked = !globalLocked;
  btnLockAll.textContent = globalLocked ? "🔒" : "🔓";
  btnLockAll.classList.toggle("locked", globalLocked);
  syncLockVisuals();
});

btnFocus.addEventListener("click", () => {
  focusMode = !focusMode;
  btnFocus.classList.toggle("active", focusMode);
  if (!focusMode) {
    focusedTable = null;
    clearVisualModes();
  } else {
    showBanner("Focus Mode: click any table to isolate it and its direct connections.");
  }
});

btnOrphans.addEventListener("click", () => {
  orphanMode = !orphanMode;
  btnOrphans.classList.toggle("active", orphanMode);
  if (orphanMode && currentData && !currentData.error) {
    const orphans = getOrphanIds();
    showBanner(
      orphans.size
        ? `Orphan Finder: ${orphans.size} disconnected table(s) highlighted (${Array.from(orphans).join(", ")}).`
        : "Orphan Finder: Every table is connected!"
    );
  } else {
    clearBanner();
  }
  syncModeStyles();
});

rlsRoleSelect.addEventListener("change", () => {
  rlsSimRole = rlsRoleSelect.value;
  if (rlsSimRole) {
    showBanner(
      `RLS Role Simulator (${rlsSimRole}): Red = Exposed (RLS OFF), Amber = Locked Out (RLS ON, 0 policies), Green = Protected.`
    );
  } else {
    clearBanner();
  }
  if (currentData && !currentData.error) render(currentData);
});

btnJoinMode.addEventListener("click", () => {
  joinMode = !joinMode;
  joinSelection = [];
  btnJoinMode.classList.toggle("active", joinMode);
  if (joinMode) showBanner("JOIN Builder: click any 2 tables to trace the shortest FK JOIN path.");
  else clearVisualModes();
  syncModeStyles();
});

btnHealth.addEventListener("click", () => {
  healthPanel.classList.toggle("hidden");
  btnHealth.classList.toggle("active", !healthPanel.classList.contains("hidden"));
});

document.getElementById("btnCloseHealth").addEventListener("click", () => {
  healthPanel.classList.add("hidden");
  btnHealth.classList.remove("active");
});

btnGitDiff.addEventListener("click", () => {
  if (gitDiffState) {
    gitDiffState = null;
    btnGitDiff.classList.remove("active");
    btnOpenMigration.classList.add("hidden");
    clearBanner();
    if (currentData) render(currentData);
    return;
  }
  vscode.postMessage({ type: "requestGitDiff" });
});

btnOpenMigration.addEventListener("click", () => {
  if (!gitDiffState) return;
  openCodeModal(
    "Auto-Generated Migration SQL & Zero-Downtime Risks",
    gitDiffState.migrationSql,
    gitDiffState.migrationRisks,
    true
  );
});

btnSaveLayout.addEventListener("click", () => {
  if (!currentData || currentData.error) return;
  const positions = {};
  savedPositions.forEach((p, id) => {
    positions[id] = [Math.round(p.x), Math.round(p.y)];
  });
  const colors = {};
  tableColors.forEach((c, id) => {
    if (c) colors[id] = c;
  });

  vscode.postMessage({
    type: "saveLayout",
    dialect: currentData.dialect,
    layout: {
      positions,
      locked: Array.from(lockedTables),
      colors,
      notes: stickyNotes
    }
  });
});

alignSelect.addEventListener("change", (e) => {
  const mode = e.target.value;
  e.target.value = "";
  if (mode && currentData && !currentData.error) applyAlignment(mode);
});

exportSelect.addEventListener("change", (e) => {
  const mode = e.target.value;
  e.target.value = "";
  if (!mode || !currentData || currentData.error) return;
  if (mode === "svg") exportPureSvg();
  else if (mode === "png") exportHighResPng();
  else if (mode === "pdf") {
    fitToView();
    setTimeout(() => window.print(), 150);
  } else if (mode === "mermaid-copy") {
    vscode.postMessage({
      type: "copyClipboard",
      text: generateMermaid(currentData),
      label: "Mermaid ERD copied."
    });
  } else if (mode === "mermaid-file") {
    vscode.postMessage({ type: "exportFile", format: "mmd", content: generateMermaid(currentData) });
  }
});

btnClearMode.addEventListener("click", () => {
  focusMode = false;
  focusedTable = null;
  orphanMode = false;
  rlsSimRole = "";
  rlsRoleSelect.value = "";
  joinMode = false;
  joinSelection = [];
  blastState = null;
  gitDiffState = null;
  btnFocus.classList.remove("active");
  btnOrphans.classList.remove("active");
  btnJoinMode.classList.remove("active");
  btnGitDiff.classList.remove("active");
  btnOpenMigration.classList.add("hidden");
  clearBanner();
  if (currentData && !currentData.error) render(currentData);
});

searchInput.addEventListener("input", () => {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) {
    cardMap.forEach((c) => c.classList.remove("dimmed", "highlighted"));
    return;
  }
  let firstMatch = null;
  cardMap.forEach((card, id) => {
    const match = id.toLowerCase().includes(q);
    card.classList.toggle("highlighted", match);
    card.classList.toggle("dimmed", !match);
    if (match && !firstMatch) firstMatch = id;
  });
  if (firstMatch) centerOnTable(firstMatch);
});

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
});

// --- Fast Query Studio Modal ---
btnQueryStudio.addEventListener("click", () => {
  if (!currentData || currentData.error) return;
  openQueryStudio("picker");
});

document.getElementById("btnCloseQuery").addEventListener("click", () => {
  queryModal.classList.add("hidden");
});

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchQueryTab(btn.dataset.tab));
});

function switchQueryTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${tabName}`));
}

function openQueryStudio(tabName, preselectTableId = null) {
  populatePickerTree();
  populateCrudControls(preselectTableId);
  refreshSeedOutput();
  document.getElementById("aiOutput").textContent = G.generateAiContext(currentData);
  refreshConvertOutput();
  switchQueryTab(tabName);
  queryModal.classList.remove("hidden");
}

function populatePickerTree() {
  const tree = document.getElementById("pickerTree");
  tree.innerHTML = "";
  currentData.tables.forEach((t) => {
    const grp = document.createElement("div");
    grp.className = "picker-group";
    grp.innerHTML = `<div class="picker-group-title">${escapeHtml(t.id)}</div>`;
    t.columns.forEach((c) => {
      const lbl = document.createElement("label");
      lbl.className = "picker-col";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.tableId = t.id;
      cb.dataset.colName = c.name;
      cb.addEventListener("change", refreshPickerOutput);
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(`${c.name} (${c.type})`));
      grp.appendChild(lbl);
    });
    tree.appendChild(grp);
  });
  refreshPickerOutput();
}

function refreshPickerOutput() {
  const checked = Array.from(document.querySelectorAll("#pickerTree input:checked")).map((cb) => ({
    tableId: cb.dataset.tableId,
    colName: cb.dataset.colName
  }));
  const sql = G.buildVisualSelectQuery(currentData, checked, {
    joinType: document.getElementById("pickerJoinType").value,
    where: document.getElementById("pickerWhere").value,
    orderBy: document.getElementById("pickerOrder").value,
    limit: document.getElementById("pickerLimit").value
  });
  document.getElementById("pickerOutput").textContent = sql;
}

["pickerJoinType", "pickerWhere", "pickerOrder", "pickerLimit"].forEach((id) => {
  document.getElementById(id).addEventListener("input", refreshPickerOutput);
  document.getElementById(id).addEventListener("change", refreshPickerOutput);
});

document.getElementById("btnClearPicker").addEventListener("click", () => {
  document.querySelectorAll("#pickerTree input:checked").forEach((cb) => (cb.checked = false));
  refreshPickerOutput();
});

document.getElementById("btnCopyPicker").addEventListener("click", () => {
  vscode.postMessage({
    type: "copyClipboard",
    text: document.getElementById("pickerOutput").textContent,
    label: "Visual SELECT query copied."
  });
});

function populateCrudControls(preselectTableId) {
  const sel = document.getElementById("crudTableSelect");
  sel.innerHTML = "";
  currentData.tables.forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = t.id;
    sel.appendChild(opt);
  });
  if (preselectTableId && currentData.tables.some((t) => t.id === preselectTableId)) {
    sel.value = preselectTableId;
  }
  refreshCrudOutput();
}

function refreshCrudOutput() {
  const tid = document.getElementById("crudTableSelect").value;
  const fmt = document.getElementById("crudFormatSelect").value;
  const tbl = currentData.tables.find((t) => t.id === tid);
  if (!tbl) return;

  let out = "";
  if (fmt === "sql") out = G.generateCrudSql(tbl, currentData.dialect);
  else if (fmt === "ts") out = G.generateTypeScript(tbl);
  else if (fmt === "py") out = G.generatePydantic(tbl);
  else if (fmt === "zod") out = G.generateZod(tbl);
  document.getElementById("crudOutput").textContent = out;
}

document.getElementById("crudTableSelect").addEventListener("change", refreshCrudOutput);
document.getElementById("crudFormatSelect").addEventListener("change", refreshCrudOutput);
document.getElementById("btnCopyCrud").addEventListener("click", () => {
  vscode.postMessage({
    type: "copyClipboard",
    text: document.getElementById("crudOutput").textContent,
    label: "Copied CRUD / model code."
  });
});

document.getElementById("btnGenSeed").addEventListener("click", () => {
  seedMode = "seed";
  document.getElementById("btnGenSeed").classList.add("active");
  document.getElementById("btnGenDelete").classList.remove("active");
  refreshSeedOutput();
});

document.getElementById("btnGenDelete").addEventListener("click", () => {
  seedMode = "delete";
  document.getElementById("btnGenDelete").classList.add("active");
  document.getElementById("btnGenSeed").classList.remove("active");
  refreshSeedOutput();
});

document.getElementById("seedRowCount").addEventListener("input", refreshSeedOutput);

function refreshSeedOutput() {
  const rows = clamp(parseInt(document.getElementById("seedRowCount").value, 10) || 2, 1, 10);
  document.getElementById("seedOutput").textContent =
    seedMode === "seed" ? G.generateSeedSql(currentData, rows) : G.generateSafeDeleteSql(currentData);
}

document.getElementById("btnCopySeed").addEventListener("click", () => {
  vscode.postMessage({
    type: "copyClipboard",
    text: document.getElementById("seedOutput").textContent,
    label: "Copied SQL script."
  });
});

document.getElementById("btnCopyAi").addEventListener("click", () => {
  vscode.postMessage({
    type: "copyClipboard",
    text: document.getElementById("aiOutput").textContent,
    label: "AI Agent context copied."
  });
});

function refreshConvertOutput() {
  const target = document.getElementById("convertTargetSelect").value;
  const res = G.convertSchemaToDialect(currentData, target);
  document.getElementById("convertOutput").textContent = res.code;
  const notesEl = document.getElementById("convertNotes");
  notesEl.innerHTML = res.notes.length
    ? res.notes.map((n) => `<span class="hint-chip">${escapeHtml(n)}</span>`).join("")
    : `<span class="hint">Clean 1:1 conversion — no dialect warnings.</span>`;
}

document.getElementById("convertTargetSelect").addEventListener("change", refreshConvertOutput);
document.getElementById("btnCopyConvert").addEventListener("click", () => {
  vscode.postMessage({
    type: "copyClipboard",
    text: document.getElementById("convertOutput").textContent,
    label: "Converted schema copied."
  });
});
document.getElementById("btnSaveConvertKes").addEventListener("click", () => {
  const target = document.getElementById("convertTargetSelect").value;
  vscode.postMessage({
    type: "createKesFile",
    suggestedName: `converted_${target}.kes`,
    content: document.getElementById("convertOutput").textContent
  });
});

// --- Smart DB Import Modal ---
const importDialectSelect = document.getElementById("importDialectSelect");
const importQueryPreview = document.getElementById("importQueryPreview");
const importResultInput = document.getElementById("importResultInput");

function syncImportQueryPreview() {
  importQueryPreview.textContent = G.SMART_IMPORT_QUERIES[importDialectSelect.value] || "";
}
importDialectSelect.addEventListener("change", syncImportQueryPreview);

btnImportDb.addEventListener("click", () => {
  syncImportQueryPreview();
  importModal.classList.remove("hidden");
});

document.getElementById("btnCloseImport").addEventListener("click", () => {
  importModal.classList.add("hidden");
});

document.getElementById("btnCopyImportQuery").addEventListener("click", () => {
  vscode.postMessage({
    type: "copyClipboard",
    text: importQueryPreview.textContent,
    label: "Read-only introspection query copied."
  });
});

function runImport(replaceCurrent) {
  try {
    const dialect = importDialectSelect.value;
    const kesCode = G.convertImportToKes(importResultInput.value, dialect);
    importModal.classList.add("hidden");
    importResultInput.value = "";
    if (replaceCurrent) {
      vscode.postMessage({ type: "replaceWithKes", content: kesCode });
    } else {
      vscode.postMessage({
        type: "createKesFile",
        suggestedName: `imported_${dialect}.kes`,
        content: kesCode
      });
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

document.getElementById("btnImportReplace").addEventListener("click", () => runImport(true));
document.getElementById("btnImportNewFile").addEventListener("click", () => runImport(false));

// --- Visual Add Table & Add Column Modal ---
document.getElementById("btnCloseAdd").addEventListener("click", () => {
  addModal.classList.add("hidden");
});

document.getElementById("btnConfirmAdd").addEventListener("click", () => {
  if (addModalHandler) addModalHandler();
});

btnAddTable.addEventListener("click", () => {
  if (!currentData || currentData.error) return;
  addModalTitle.textContent = "Add New Table to .kes";
  const defaultPkType =
    currentData.dialect === "postgres"
      ? "SERIAL"
      : currentData.dialect === "mysql" || currentData.dialect === "mariadb"
      ? "INT AUTO_INCREMENT"
      : currentData.dialect === "sqlite"
      ? "INTEGER"
      : currentData.dialect === "prisma"
      ? "Int"
      : "INT";

  addModalBody.innerHTML = `
    <div class="form-row">
      <input id="newTblSchema" placeholder="Schema (optional)" style="width:140px" />
      <input id="newTblName" placeholder="Table name (e.g. payments)" style="flex:1" />
    </div>
    <label class="field-lbl">Columns (one per line: name TYPE [PK] [NN] [UQ]):</label>
    <textarea id="newTblCols" rows="5">id ${defaultPkType} PK
name VARCHAR(120) NN
created_at TIMESTAMP</textarea>
  `;

  addModalHandler = () => {
    const tName = document.getElementById("newTblName").value.trim();
    const schema = document.getElementById("newTblSchema").value.trim();
    const rawCols = document.getElementById("newTblCols").value.trim();
    if (!tName) return showToast("Enter a table name.", true);

    const cols = rawCols
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        const upperFlags = parts.slice(2).map((f) => f.toUpperCase());
        return {
          name: parts[0],
          type: parts[1] || "TEXT",
          pk: upperFlags.includes("PK"),
          notNull: upperFlags.includes("NN") || upperFlags.includes("PK"),
          unique: upperFlags.includes("UQ")
        };
      });

    const snippet = G.buildNewTableSnippet(currentData.dialect, tName, schema, cols);
    vscode.postMessage({ type: "appendSnippet", snippet, toast: `Added table '${tName}'.` });
    addModal.classList.add("hidden");
  };
  addModal.classList.remove("hidden");
});

function openAddColumnModal(tableId) {
  addModalTitle.textContent = `Add Column to ${tableId}`;
  const tableOptions = currentData.tables
    .filter((t) => !t.isView)
    .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.id)}</option>`)
    .join("");

  addModalBody.innerHTML = `
    <div class="form-row">
      <input id="newColName" placeholder="Column name (e.g. status)" style="flex:1" />
      <input id="newColType" placeholder="Type (e.g. VARCHAR(50))" value="VARCHAR(100)" style="width:155px" />
    </div>
    <div class="form-row">
      <label><input id="newColNN" type="checkbox" checked /> NOT NULL</label>
      <label><input id="newColUQ" type="checkbox" /> UNIQUE</label>
    </div>
    <div class="form-row">
      <label>Optional FK References:</label>
      <select id="newColRefTbl"><option value="">None</option>${tableOptions}</select>
      <input id="newColRefCol" placeholder="col (id)" value="id" style="width:80px" />
    </div>
  `;

  addModalHandler = () => {
    const colName = document.getElementById("newColName").value.trim();
    const colType = document.getElementById("newColType").value.trim() || "TEXT";
    const nn = document.getElementById("newColNN").checked;
    const uq = document.getElementById("newColUQ").checked;
    const refTbl = document.getElementById("newColRefTbl").value;
    const refCol = document.getElementById("newColRefCol").value.trim() || "id";
    if (!colName) return showToast("Enter a column name.", true);

    let colDef = `${colName} ${colType}${nn ? " NOT NULL" : ""}${uq ? " UNIQUE" : ""}`;
    if (refTbl && currentData.isSqlDialect) {
      colDef += ` REFERENCES ${refTbl}(${refCol})`;
    }
    if (currentData.dialect === "prisma") {
      colDef = `${colName} ${colType}${nn ? "" : "?"}${uq ? " @unique" : ""}`;
    }

    vscode.postMessage({
      type: "addColumnToTable",
      dialect: currentData.dialect,
      tableId,
      colDef
    });
    addModal.classList.add("hidden");
  };
  addModal.classList.remove("hidden");
}

// --- Sticky Notes ---
btnAddNote.addEventListener("click", () => {
  if (!currentData || currentData.error) return;
  const vr = viewport.getBoundingClientRect();
  const wx = Math.round((vr.width / 2 - panX) / zoom - 100);
  const wy = Math.round((vr.height / 2 - panY) / zoom - 50);
  stickyNotes.push({ id: `n_${Date.now()}`, x: wx, y: wy, text: "Schema note..." });
  renderNotes();
  showToast("Note added. Click 'Save Layout' to persist in .kes.");
});

function renderNotes() {
  noteLayer.innerHTML = "";
  stickyNotes.forEach((note) => {
    const el = document.createElement("div");
    el.className = "sticky-note";
    el.style.left = `${note.x}px`;
    el.style.top = `${note.y}px`;

    const hdr = document.createElement("div");
    hdr.className = "sticky-header";
    hdr.innerHTML = `<span>📌 Note</span>`;

    const del = document.createElement("button");
    del.type = "button";
    del.className = "icon-btn";
    del.textContent = "✕";
    del.addEventListener("mousedown", (e) => e.stopPropagation());
    del.addEventListener("click", () => {
      stickyNotes = stickyNotes.filter((n) => n.id !== note.id);
      renderNotes();
    });
    hdr.appendChild(del);

    hdr.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      activeDrag = {
        type: "note",
        note,
        el,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startX: note.x,
        startY: note.y
      };
    });

    const ta = document.createElement("textarea");
    ta.value = note.text;
    ta.addEventListener("mousedown", (e) => e.stopPropagation());
    ta.addEventListener("input", () => {
      note.text = ta.value;
    });

    el.appendChild(hdr);
    el.appendChild(ta);
    noteLayer.appendChild(el);
  });
}

// --- Code Modal (JOIN & Migration SQL) ---
function openCodeModal(title, sqlText, risks = [], allowSaveSql = false) {
  codeModalTitle.textContent = title;
  codeModalBody.textContent = sqlText;
  btnSaveCodeSql.classList.toggle("hidden", !allowSaveSql);
  if (risks && risks.length) {
    codeModalRisks.innerHTML = risks.map((r) => `<div>⚠️ ${escapeHtml(r.msg)}</div>`).join("");
    codeModalRisks.classList.remove("hidden");
  } else {
    codeModalRisks.classList.add("hidden");
  }
  codeModal.classList.remove("hidden");
}

document.getElementById("btnCloseCode").addEventListener("click", () => codeModal.classList.add("hidden"));
document.getElementById("btnCopyCodeModal").addEventListener("click", () => {
  vscode.postMessage({ type: "copyClipboard", text: codeModalBody.textContent, label: "SQL copied." });
});
btnSaveCodeSql.addEventListener("click", () => {
  vscode.postMessage({ type: "exportFile", format: "sql", content: codeModalBody.textContent });
});

// --- Canvas Pan, Zoom & Drag ---
viewport.addEventListener(
  "wheel",
  (e) => {
    if (!currentData || currentData.error || !queryModal.classList.contains("hidden") || !importModal.classList.contains("hidden")) return;
    e.preventDefault();
    const rect = viewport.getBoundingClientRect();
    zoomAtPoint(zoom * (e.deltaY < 0 ? 1.1 : 0.9), e.clientX - rect.left, e.clientY - rect.top);
  },
  { passive: false }
);

viewport.addEventListener("mousedown", (e) => {
  if (
    e.button !== 0 ||
    e.target.closest(".table-card") ||
    e.target.closest(".sticky-note") ||
    e.target.closest(".side-panel") ||
    e.target.closest(".modal") ||
    e.target.closest("#minimapWrap")
  ) return;

  activeDrag = {
    type: "pan",
    startClientX: e.clientX,
    startClientY: e.clientY,
    startPanX: panX,
    startPanY: panY
  };
  viewport.classList.add("panning");
});

window.addEventListener("mousemove", (e) => {
  if (!activeDrag) return;
  if (activeDrag.type === "pan") {
    panX = activeDrag.startPanX + (e.clientX - activeDrag.startClientX);
    panY = activeDrag.startPanY + (e.clientY - activeDrag.startClientY);
    applyTransform();
  } else if (activeDrag.type === "card") {
    let nx = activeDrag.startCardX + (e.clientX - activeDrag.startClientX) / zoom;
    let ny = activeDrag.startCardY + (e.clientY - activeDrag.startClientY) / zoom;
    if (snapToGrid) {
      nx = Math.round(nx / GRID_SIZE) * GRID_SIZE;
      ny = Math.round(ny / GRID_SIZE) * GRID_SIZE;
    }
    activeDrag.card.style.left = `${nx}px`;
    activeDrag.card.style.top = `${ny}px`;
    savedPositions.set(activeDrag.tableId, { x: nx, y: ny });
    drawSchemaBoxes();
    drawEdges(currentData.relations);
    drawMinimap();
  } else if (activeDrag.type === "note") {
    activeDrag.note.x = Math.round(activeDrag.startX + (e.clientX - activeDrag.startClientX) / zoom);
    activeDrag.note.y = Math.round(activeDrag.startY + (e.clientY - activeDrag.startClientY) / zoom);
    activeDrag.el.style.left = `${activeDrag.note.x}px`;
    activeDrag.el.style.top = `${activeDrag.note.y}px`;
  }
});

window.addEventListener("mouseup", () => {
  if (!activeDrag) return;
  if (activeDrag.type === "pan") viewport.classList.remove("panning");
  activeDrag = null;
});

minimap.addEventListener("click", (e) => {
  if (!minimapBounds) return;
  const r = minimap.getBoundingClientRect();
  const worldX = minimapBounds.minX + (e.clientX - r.left - minimapBounds.padX) / minimapBounds.scale;
  const worldY = minimapBounds.minY + (e.clientY - r.top - minimapBounds.padY) / minimapBounds.scale;
  const vr = viewport.getBoundingClientRect();
  panX = vr.width / 2 - worldX * zoom;
  panY = vr.height / 2 - worldY * zoom;
  applyTransform();
});

// --- Incoming Messages from Extension ---
window.addEventListener("message", (event) => {
  const msg = event.data;
  if (msg?.type === "schemaUpdate") {
    currentData = msg.payload;
    if (!loadedFileLayoutOnce && currentData?.savedLayout) {
      loadedFileLayoutOnce = true;
      const { positions, locked, colors, notes } = currentData.savedLayout;
      if (positions) {
        Object.entries(positions).forEach(([id, c]) => {
          if (Array.isArray(c) && c.length === 2) savedPositions.set(id, { x: c[0], y: c[1] });
        });
      }
      if (Array.isArray(locked)) locked.forEach((id) => lockedTables.add(id));
      if (colors) Object.entries(colors).forEach(([id, hex]) => tableColors.set(id, hex));
      if (Array.isArray(notes)) stickyNotes = notes;
    }
    render(currentData);
  } else if (msg?.type === "toast") {
    showToast(msg.text, msg.isError);
  } else if (msg?.type === "gitDiffResult") {
    if (msg.payload?.error) return showToast(msg.payload.error, true);
    gitDiffState = msg.payload;
    btnGitDiff.classList.add("active");
    btnOpenMigration.classList.remove("hidden");
    const added = gitDiffState.addedTables.length;
    const mod = Object.keys(gitDiffState.tableDiffs).length;
    const rem = gitDiffState.removedTables.length;
    const riskCount = gitDiffState.migrationRisks.length;
    showBanner(
      `Git Diff vs HEAD: +${added} added, ~${mod} modified, -${rem} removed · ${riskCount} migration risk(s)`,
      riskCount > 0
    );
    if (currentData) render(currentData);
  }
});

// --- Utility Helpers ---
function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function escapeXml(s) { return escapeHtml(s).replace(/'/g, "&apos;"); }

function showToast(text, isError = false) {
  toastEl.textContent = text;
  toastEl.classList.toggle("error", Boolean(isError));
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 3200);
}

function showBanner(text, isDanger = false) {
  modeBannerText.textContent = text;
  modeBanner.classList.toggle("danger", isDanger);
  modeBanner.classList.remove("hidden");
}

function clearBanner() { modeBanner.classList.add("hidden"); }

function clearVisualModes() {
  blastState = null;
  focusedTable = null;
  joinSelection = [];
  clearBanner();
  syncModeStyles();
  if (currentData && !currentData.error) drawEdges(currentData.relations);
}

function getSchemaColor(schema) {
  if (!currentData) return SCHEMA_COLORS[0];
  return SCHEMA_COLORS[Math.max(0, currentData.schemas.indexOf(schema)) % SCHEMA_COLORS.length];
}

function getOrphanIds() {
  const connected = new Set();
  currentData.relations.forEach((r) => {
    if (!r.broken) {
      connected.add(r.fromId);
      connected.add(r.toId);
    }
  });
  const orphans = new Set();
  currentData.tables.forEach((t) => {
    if (!t.isView && !connected.has(t.id)) orphans.add(t.id);
  });
  return orphans;
}

function applyTransform() {
  world.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  const step = GRID_SIZE * zoom;
  viewport.style.backgroundSize = `${step}px ${step}px`;
  viewport.style.backgroundPosition = `${panX}px ${panY}px`;
  btnZoomReset.textContent = `${Math.round(zoom * 100)}%`;
  drawMinimap();
}

function zoomAtPoint(newZoom, mx, my) {
  const clamped = clamp(newZoom, MIN_ZOOM, MAX_ZOOM);
  const ratio = clamped / zoom;
  panX = mx - (mx - panX) * ratio;
  panY = my - (my - panY) * ratio;
  zoom = clamped;
  applyTransform();
}

function zoomAtCenter(newZoom) {
  const r = viewport.getBoundingClientRect();
  zoomAtPoint(newZoom, r.width / 2, r.height / 2);
}

function centerOnTable(tableId) {
  const card = cardMap.get(tableId);
  if (!card) return;
  const r = viewport.getBoundingClientRect();
  panX = r.width / 2 - (card.offsetLeft + card.offsetWidth / 2) * zoom;
  panY = r.height / 2 - (card.offsetTop + card.offsetHeight / 2) * zoom;
  applyTransform();
}

function fitToView() {
  if (!cardMap.size) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  cardMap.forEach((c) => {
    minX = Math.min(minX, c.offsetLeft);
    minY = Math.min(minY, c.offsetTop);
    maxX = Math.max(maxX, c.offsetLeft + c.offsetWidth);
    maxY = Math.max(maxY, c.offsetTop + c.offsetHeight);
  });
  const rect = viewport.getBoundingClientRect();
  const pad = 70;
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  zoom = clamp(Math.min((rect.width - pad * 2) / w, (rect.height - pad * 2) / h, 1.1), MIN_ZOOM, MAX_ZOOM);
  panX = (rect.width - w * zoom) / 2 - minX * zoom;
  panY = (rect.height - h * zoom) / 2 - minY * zoom;
  applyTransform();
}

function isTableLocked(id) { return globalLocked || lockedTables.has(id); }

function syncLockVisuals() {
  cardMap.forEach((card, id) => {
    const locked = isTableLocked(id);
    card.classList.toggle("is-locked", locked);
    const btn = card.querySelector(".card-lock-btn");
    if (btn) btn.textContent = locked ? "🔒" : "🔓";
  });
}

function setCardPos(id, card, x, y) {
  const rx = snapToGrid ? Math.round(x / GRID_SIZE) * GRID_SIZE : x;
  const ry = snapToGrid ? Math.round(y / GRID_SIZE) * GRID_SIZE : y;
  card.style.left = `${rx}px`;
  card.style.top = `${ry}px`;
  savedPositions.set(id, { x: rx, y: ry });
}

function applyAlignment(mode) {
  const unlocked = currentData.tables
    .map((t) => ({ table: t, id: t.id, card: cardMap.get(t.id) }))
    .filter((e) => e.card && !isTableLocked(e.id));

  if (!unlocked.length) return;
  const gapX = 140;
  const gapY = 70;

  if (mode === "schema") {
    const bySchema = new Map();
    unlocked.forEach((u) => {
      if (!bySchema.has(u.table.schema)) bySchema.set(u.table.schema, []);
      bySchema.get(u.table.schema).push(u);
    });
    let sx = 60;
    for (const items of bySchema.values()) {
      let sy = 60, maxW = 0;
      items.forEach((item) => {
        setCardPos(item.id, item.card, sx, sy);
        sy += item.card.offsetHeight + gapY;
        maxW = Math.max(maxW, item.card.offsetWidth);
      });
      sx += maxW + 170;
    }
  } else if (mode === "grid") {
    const cols = Math.min(3, Math.ceil(Math.sqrt(unlocked.length)));
    let x = 60, y = 60, rowMaxH = 0;
    unlocked.forEach((item, idx) => {
      if (idx > 0 && idx % cols === 0) { x = 60; y += rowMaxH + gapY; rowMaxH = 0; }
      setCardPos(item.id, item.card, x, y);
      x += item.card.offsetWidth + gapX;
      rowMaxH = Math.max(rowMaxH, item.card.offsetHeight);
    });
  } else if (mode === "row") {
    let x = 60;
    unlocked.forEach((item) => { setCardPos(item.id, item.card, x, 80); x += item.card.offsetWidth + gapX; });
  } else if (mode === "column") {
    let y = 60;
    unlocked.forEach((item) => { setCardPos(item.id, item.card, 80, y); y += item.card.offsetHeight + gapY; });
  } else if (mode === "top") {
    const minY = Math.min(...unlocked.map((i) => i.card.offsetTop));
    unlocked.forEach((item) => setCardPos(item.id, item.card, item.card.offsetLeft, minY));
  } else if (mode === "left") {
    const minX = Math.min(...unlocked.map((i) => i.card.offsetLeft));
    unlocked.forEach((item) => setCardPos(item.id, item.card, minX, item.card.offsetTop));
  }

  drawSchemaBoxes();
  drawEdges(currentData.relations);
  if (["schema", "grid", "row", "column"].includes(mode)) fitToView();
  else drawMinimap();
}

// --- Cascade Simulator & 2-Click Canvas JOIN ---
function simulateCascadeDelete(originId) {
  if (blastState && blastState.origin === originId) return clearVisualModes();

  const affected = new Set();
  const hitEdges = new Set();
  const queue = [originId];
  const visited = new Set([originId]);

  while (queue.length) {
    const cur = queue.shift();
    currentData.relations.forEach((rel, idx) => {
      if (!rel.broken && rel.toId === cur && rel.onDelete.includes("CASCADE")) {
        hitEdges.add(idx);
        affected.add(rel.fromId);
        if (!visited.has(rel.fromId)) {
          visited.add(rel.fromId);
          queue.push(rel.fromId);
        }
      }
    });
  }

  blastState = { origin: originId, affected, edges: hitEdges };
  showBanner(
    affected.size
      ? `BLAST RADIUS: Deleting from '${originId}' cascades to ${affected.size} table(s): ${Array.from(affected).join(", ")}`
      : `Cascade Simulator: Deleting from '${originId}' triggers NO cascading deletes.`,
    affected.size > 0
  );
  syncModeStyles();
  drawEdges(currentData.relations);
}

function handleJoinClick(tableId) {
  if (joinSelection.includes(tableId)) return;
  joinSelection.push(tableId);
  syncModeStyles();

  if (joinSelection.length < 2) {
    showBanner(`JOIN Builder: selected '${tableId}'. Now click the destination table.`);
    return;
  }

  const [start, end] = joinSelection;
  joinSelection = [];
  syncModeStyles();

  const path = G.findShortestPath(currentData.relations, start, end);
  if (!path) return showToast(`No foreign-key path between '${start}' and '${end}'.`, true);

  const lines = [`SELECT *`, `FROM ${path[0].table}`];
  for (let i = 1; i < path.length; i++) {
    const { table, edge } = path[i];
    lines.push(`INNER JOIN ${table} ON ${edge.from}.${edge.leftCol} = ${table}.${edge.rightCol}`);
  }
  lines[lines.length - 1] += ";";
  openCodeModal(`JOIN Path: ${start} → ${end} (${path.length - 1} hop${path.length > 2 ? "s" : ""})`, lines.join("\n"));
}

function syncModeStyles() {
  const orphans = orphanMode && currentData && !currentData.error ? getOrphanIds() : null;

  cardMap.forEach((card, id) => {
    card.classList.remove("blast-origin", "blast-hit", "join-selected", "dimmed", "highlighted");
    if (joinSelection.includes(id)) card.classList.add("join-selected");

    if (blastState) {
      if (id === blastState.origin) card.classList.add("blast-origin");
      else if (blastState.affected.has(id)) card.classList.add("blast-hit");
      else card.classList.add("dimmed");
    } else if (orphans) {
      card.classList.toggle("highlighted", orphans.has(id));
      card.classList.toggle("dimmed", !orphans.has(id));
    } else if (focusMode && focusedTable) {
      const neighbors = new Set([focusedTable]);
      currentData.relations.forEach((r) => {
        if (r.fromId === focusedTable) neighbors.add(r.toId);
        if (r.toId === focusedTable) neighbors.add(r.fromId);
      });
      card.classList.toggle("highlighted", neighbors.has(id));
      card.classList.toggle("dimmed", !neighbors.has(id));
    }
  });
}

// --- Render Canvas ---
function render(data) {
  nodeLayer.innerHTML = "";
  edgeLayer.innerHTML = "";
  labelLayer.innerHTML = "";
  schemaLayer.innerHTML = "";
  cardMap = new Map();

  if (data.error) {
    fileTitle.textContent = "Validation Failed";
    dialectBadge.textContent = "REJECTED";
    dialectBadge.classList.add("error");
    statsEl.textContent = "";
    btnHealth.textContent = "Health: --";
    errorOverlay.innerHTML = `<div class="error-box"><h2>Invalid .kes File</h2><p>${escapeHtml(data.error)}</p></div>`;
    errorOverlay.classList.remove("hidden");
    return;
  }

  errorOverlay.classList.add("hidden");
  dialectBadge.classList.remove("error");
  fileTitle.textContent = data.file;
  dialectBadge.textContent = data.dialectLabel;
  statsEl.textContent = `${data.tables.length} tables · ${data.relations.length} links`;

  // Health Auditor Panel with 1-Click Fix SQL
  btnHealth.textContent = `Health: ${data.healthScore}%`;
  btnHealth.classList.remove("health-good", "health-warn", "health-bad");
  btnHealth.classList.add(data.healthScore >= 90 ? "health-good" : data.healthScore >= 70 ? "health-warn" : "health-bad");

  healthList.innerHTML = "";
  if (!data.healthIssues.length) {
    healthList.innerHTML = `<div class="issue-item ok">No schema issues detected. Clean structure!</div>`;
  } else {
    data.healthIssues.forEach((issue) => {
      const el = document.createElement("div");
      el.className = `issue-item ${issue.severity}`;

      const textDiv = document.createElement("div");
      textDiv.textContent = issue.msg;
      textDiv.style.cursor = "pointer";
      textDiv.addEventListener("click", () => {
        if (cardMap.has(issue.table)) centerOnTable(issue.table);
      });
      el.appendChild(textDiv);

      if (issue.fixSql) {
        const act = document.createElement("div");
        act.className = "issue-actions";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.textContent = "Copy Fix";
        copyBtn.addEventListener("click", () => {
          vscode.postMessage({ type: "copyClipboard", text: issue.fixSql, label: "Fix SQL copied." });
        });

        const applyBtn = document.createElement("button");
        applyBtn.type = "button";
        applyBtn.className = "primary";
        applyBtn.textContent = "Apply to .kes";
        applyBtn.addEventListener("click", () => {
          vscode.postMessage({ type: "appendSnippet", snippet: issue.fixSql, toast: "Fix applied to .kes file." });
        });

        act.appendChild(copyBtn);
        act.appendChild(applyBtn);
        el.appendChild(act);
      }
      healthList.appendChild(el);
    });
  }

  const schemaIndex = new Map();
  data.schemas.forEach((s, i) => schemaIndex.set(s, i));
  const schemaRowCounters = new Map();

  data.tables.forEach((table, idx) => {
    let pos = savedPositions.get(table.id);
    if (!pos) {
      if (data.schemas.length > 1) {
        const colIdx = schemaIndex.get(table.schema) || 0;
        const rowIdx = schemaRowCounters.get(table.schema) || 0;
        schemaRowCounters.set(table.schema, rowIdx + 1);
        pos = { x: 60 + colIdx * 430, y: 70 + rowIdx * 290 };
      } else {
        pos = { x: 60 + (idx % 3) * 410, y: 60 + Math.floor(idx / 3) * 270 };
      }
      savedPositions.set(table.id, pos);
    }

    const card = document.createElement("div");
    card.className = "table-card" + (table.isView ? " is-view" : "");
    card.dataset.table = table.id;
    card.style.left = `${pos.x}px`;
    card.style.top = `${pos.y}px`;

    // RLS Simulator visuals
    let rlsSimBadge = "";
    if (rlsSimRole && !table.isView) {
      if (rlsSimRole === "service_role") {
        card.classList.add("rls-protected");
        rlsSimBadge = `<span class="rls-sim-tag protected">BYPASS</span>`;
      } else if (!table.rlsEnabled) {
        card.classList.add("rls-exposed");
        rlsSimBadge = `<span class="rls-sim-tag exposed">EXPOSED</span>`;
      } else if (table.policyCount === 0) {
        card.classList.add("rls-lockedout");
        rlsSimBadge = `<span class="rls-sim-tag lockedout">LOCKED</span>`;
      } else {
        card.classList.add("rls-protected");
        rlsSimBadge = `<span class="rls-sim-tag protected">OK</span>`;
      }
    }

    const diffForTable = gitDiffState?.tableDiffs?.[table.id];
    if (gitDiffState?.addedTables?.includes(table.id)) card.classList.add("diff-added");
    else if (diffForTable) card.classList.add("diff-modified");

    const header = document.createElement("div");
    header.className = "table-header";
    const customColor = tableColors.get(table.id);
    if (customColor) header.style.background = customColor;

    const titleWrap = document.createElement("div");
    titleWrap.className = "header-title";
    const schemaBadge =
      data.schemas.length > 1
        ? `<span class="schema-pill" style="color:${getSchemaColor(table.schema)}">${escapeHtml(table.schema)}</span>`
        : "";
    const rlsBadge = table.rlsEnabled
      ? `<span class="rls-pill" title="${table.policyCount} RLS polic(ies)">RLS${table.policyCount ? "·" + table.policyCount : ""}</span>`
      : "";
    const viewBadge = table.isView ? `<span class="schema-pill">VIEW</span>` : "";

    titleWrap.innerHTML = `${schemaBadge}<span>${escapeHtml(table.name)}</span>${viewBadge}${rlsBadge}${rlsSimBadge}`;
    header.appendChild(titleWrap);

    const actions = document.createElement("div");
    actions.className = "header-actions";

    const addIconBtn = (txt, title, cls, onClick) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `icon-btn ${cls || ""}`.trim();
      b.textContent = txt;
      b.title = title;
      b.addEventListener("mousedown", (e) => e.stopPropagation());
      b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
      actions.appendChild(b);
    };

    addIconBtn("⚡", "Quick CRUD & Models for this table", "", () => openQueryStudio("crud", table.id));

    if (!table.isView) {
      addIconBtn("+", "Add column to this table", "", () => openAddColumnModal(table.id));
      addIconBtn("💥", "Simulate ON DELETE CASCADE blast radius", "", () => simulateCascadeDelete(table.id));
    }

    addIconBtn("🎨", "Cycle table color tag", "", () => {
      const cur = tableColors.get(table.id) || "";
      const next = TABLE_PALETTE[(TABLE_PALETTE.indexOf(cur) + 1) % TABLE_PALETTE.length];
      if (next) tableColors.set(table.id, next);
      else tableColors.delete(table.id);
      header.style.background = next || "";
    });

    addIconBtn("🔓", "Lock/unlock this table", "card-lock-btn", () => {
      if (globalLocked) return;
      if (lockedTables.has(table.id)) lockedTables.delete(table.id);
      else lockedTables.add(table.id);
      syncLockVisuals();
    });

    header.appendChild(actions);
    card.appendChild(header);

    table.columns.forEach((col) => {
      const row = document.createElement("div");
      row.className = "col-row";
      row.dataset.col = `${table.id}.${col.name}`;

      if (diffForTable?.addedCols?.includes(col.name)) row.classList.add("diff-col-added");
      else if (diffForTable?.modifiedCols?.some((m) => m.name === col.name)) row.classList.add("diff-col-modified");

      const tags =
        (col.pk ? `<span class="tag pk">PK</span>` : "") +
        (col.fk ? `<span class="tag fk">FK</span>` : "") +
        (col.unique && !col.pk ? `<span class="tag uq">UQ</span>` : "") +
        (col.indexed && !col.pk && !col.unique ? `<span class="tag idx">IDX</span>` : "") +
        (col.isEnum ? `<span class="tag enum" title="Enum: ${escapeHtml((col.enumValues || []).join(", "))}">ENUM</span>` : "");

      row.innerHTML = `
        <span class="col-name">${tags}${escapeHtml(col.name)}${col.notNull ? " *" : ""}</span>
        <span class="col-type">${escapeHtml(col.type)}</span>
      `;
      card.appendChild(row);
    });

    if (diffForTable?.removedCols?.length) {
      diffForTable.removedCols.forEach((remName) => {
        const row = document.createElement("div");
        row.className = "col-row diff-col-removed";
        row.innerHTML = `<span class="col-name">${escapeHtml(remName)}</span><span class="col-type">REMOVED</span>`;
        card.appendChild(row);
      });
    }

    card.addEventListener("click", (e) => {
      if (joinMode || e.shiftKey) { e.stopPropagation(); handleJoinClick(table.id); }
      else if (focusMode) { e.stopPropagation(); focusedTable = focusedTable === table.id ? null : table.id; syncModeStyles(); }
    });

    card.addEventListener("mouseenter", () => {
      if (blastState || focusMode || orphanMode || joinMode || searchInput.value.trim()) return;
      const connected = new Set([table.id]);
      data.relations.forEach((r) => {
        if (r.fromId === table.id) connected.add(r.toId);
        if (r.toId === table.id) connected.add(r.fromId);
      });
      cardMap.forEach((c, id) => {
        c.classList.toggle("highlighted", connected.has(id));
        c.classList.toggle("dimmed", !connected.has(id));
      });
    });

    card.addEventListener("mouseleave", () => {
      if (blastState || focusMode || orphanMode || joinMode || searchInput.value.trim()) return;
      cardMap.forEach((c) => c.classList.remove("dimmed", "highlighted"));
    });

    header.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || isTableLocked(table.id) || joinMode || e.shiftKey) return;
      e.stopPropagation();
      activeDrag = {
        type: "card",
        tableId: table.id,
        card,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startCardX: card.offsetLeft,
        startCardY: card.offsetTop
      };
    });

    nodeLayer.appendChild(card);
    cardMap.set(table.id, card);
  });

  renderNotes();
  syncLockVisuals();
  syncModeStyles();
  drawSchemaBoxes();
  drawEdges(data.relations);

  if (firstRender) {
    firstRender = false;
    fitToView();
  } else {
    applyTransform();
  }
}

function drawSchemaBoxes() {
  schemaLayer.innerHTML = "";
  if (!currentData || currentData.schemas.length <= 1) return;

  const groups = new Map();
  currentData.tables.forEach((t) => {
    const card = cardMap.get(t.id);
    if (!card) return;
    if (!groups.has(t.schema)) {
      groups.set(t.schema, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
    }
    const g = groups.get(t.schema);
    g.minX = Math.min(g.minX, card.offsetLeft);
    g.minY = Math.min(g.minY, card.offsetTop);
    g.maxX = Math.max(g.maxX, card.offsetLeft + card.offsetWidth);
    g.maxY = Math.max(g.maxY, card.offsetTop + card.offsetHeight);
  });

  groups.forEach((b, schema) => {
    const pad = 28;
    const color = getSchemaColor(schema);
    const box = document.createElement("div");
    box.className = "schema-box";
    box.style.left = `${b.minX - pad}px`;
    box.style.top = `${b.minY - pad - 8}px`;
    box.style.width = `${b.maxX - b.minX + pad * 2}px`;
    box.style.height = `${b.maxY - b.minY + pad * 2 + 8}px`;
    box.style.borderColor = color;
    box.innerHTML = `<div class="schema-box-label" style="color:${color}">schema: ${escapeHtml(schema)}</div>`;
    schemaLayer.appendChild(box);
  });
}

function computeEdgeGeometry(rel) {
  const fromCard = cardMap.get(rel.fromId);
  const toCard = cardMap.get(rel.toId);
  if (!fromCard || !toCard) return null;

  const fromRow = fromCard.querySelector(`[data-col="${CSS.escape(rel.fromId + "." + rel.fromCol)}"]`);
  const toRow = toCard.querySelector(`[data-col="${CSS.escape(rel.toId + "." + rel.toCol)}"]`);
  if (!fromRow || !toRow) return null;

  const fLeft = fromCard.offsetLeft;
  const fRight = fLeft + fromCard.offsetWidth;
  const fY = fromCard.offsetTop + fromRow.offsetTop + fromRow.offsetHeight / 2;

  const tLeft = toCard.offsetLeft;
  const tRight = tLeft + toCard.offsetWidth;
  const tY = toCard.offsetTop + toRow.offsetTop + toRow.offsetHeight / 2;

  let x1, x2, cx1, cx2;
  const margin = 30;

  if (fRight + margin < tLeft) {
    x1 = fRight;
    x2 = tLeft;
    const bend = Math.max(60, (x2 - x1) * 0.45);
    cx1 = x1 + bend;
    cx2 = x2 - bend;
  } else if (tRight + margin < fLeft) {
    x1 = fLeft;
    x2 = tRight;
    const bend = Math.max(60, (x1 - x2) * 0.45);
    cx1 = x1 - bend;
    cx2 = x2 + bend;
  } else {
    x1 = fRight;
    x2 = tRight;
    const loopOut = Math.max(fRight, tRight) + 85;
    cx1 = loopOut;
    cx2 = loopOut;
  }

  const midX = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2;
  const midY = 0.125 * fY + 0.375 * fY + 0.375 * tY + 0.125 * tY;
  return { x1, fY, cx1, cx2, x2, tY, midX, midY };
}

function buildMarkerDefs(prefix) {
  const colors = { blue: "#38bdf8", orange: "#f97316", red: "#ef4444" };
  let defs = "<defs>";
  Object.entries(colors).forEach(([name, hex]) => {
    // Crow's foot MANY at marker-start (refX=0 sits on FK card edge)
    defs += `
      <marker id="${prefix}many-${name}" markerWidth="14" markerHeight="12" refX="0" refY="6" orient="auto">
        <path d="M 12 6 L 0 1 M 12 6 L 0 6 M 12 6 L 0 11 M 12 2 L 12 10" stroke="${hex}" stroke-width="1.6" fill="none" />
      </marker>
      <marker id="${prefix}one-start-${name}" markerWidth="12" markerHeight="12" refX="0" refY="6" orient="auto">
        <path d="M 0 6 L 12 6 M 5 1.5 L 5 10.5 M 9 1.5 L 9 10.5" stroke="${hex}" stroke-width="1.6" fill="none" />
      </marker>
      <marker id="${prefix}one-end-${name}" markerWidth="12" markerHeight="12" refX="12" refY="6" orient="auto">
        <path d="M 0 6 L 12 6 M 5 1.5 L 5 10.5 M 8.5 1.5 L 8.5 10.5" stroke="${hex}" stroke-width="1.6" fill="none" />
      </marker>
    `;
  });
  return defs + "</defs>";
}

function drawEdges(relations) {
  edgeLayer.innerHTML = buildMarkerDefs("");
  labelLayer.innerHTML = "";
  const svgNS = "http://www.w3.org/2000/svg";

  relations.forEach((rel, idx) => {
    if (rel.broken) return;
    const g = computeEdgeGeometry(rel);
    if (!g) return;

    const isBlastHit = blastState?.edges?.has(idx);
    const isCascade = rel.onDelete.includes("CASCADE");
    const theme = isBlastHit ? "red" : isCascade ? "orange" : "blue";
    const stroke = isBlastHit ? "#ef4444" : isCascade ? "#f97316" : "#38bdf8";
    const startMarker = rel.cardinality === "1:1" ? `url(#one-start-${theme})` : `url(#many-${theme})`;

    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", `M ${g.x1} ${g.fY} C ${g.cx1} ${g.fY}, ${g.cx2} ${g.tY}, ${g.x2} ${g.tY}`);
    path.setAttribute("stroke", stroke);
    path.setAttribute("stroke-width", isBlastHit ? "3" : "2");
    path.setAttribute("fill", "none");
    path.setAttribute("marker-start", startMarker);
    path.setAttribute("marker-end", `url(#one-end-${theme})`);
    if (blastState && !isBlastHit) path.setAttribute("opacity", "0.2");
    edgeLayer.appendChild(path);

    // Floating label on top-most #labelLayer (never hidden behind cards!)
    const shortDel = rel.onDelete ? rel.onDelete.replace(/^ON DELETE\s+/i, "") : "";
    const pillText = shortDel ? `${rel.cardinality} · ${shortDel}` : rel.cardinality;
    const pillW = pillText.length * 5.8 + 14;

    const wrap = document.createElementNS(svgNS, "g");
    if (blastState && !isBlastHit) wrap.setAttribute("opacity", "0.2");

    const titleEl = document.createElementNS(svgNS, "title");
    titleEl.textContent = `${rel.fromId}.${rel.fromCol} → ${rel.toId}.${rel.toCol} (${rel.cardinality}${rel.onDelete ? " " + rel.onDelete : ""})`;
    wrap.appendChild(titleEl);

    const bg = document.createElementNS(svgNS, "rect");
    bg.setAttribute("x", String(g.midX - pillW / 2));
    bg.setAttribute("y", String(g.midY - 9));
    bg.setAttribute("width", String(pillW));
    bg.setAttribute("height", "18");
    bg.setAttribute("rx", "9");
    bg.setAttribute("fill", "#0f172a");
    bg.setAttribute("stroke", stroke);
    bg.setAttribute("stroke-width", "1.2");
    wrap.appendChild(bg);

    const label = document.createElementNS(svgNS, "text");
    label.setAttribute("x", String(g.midX));
    label.setAttribute("y", String(g.midY + 3.4));
    label.setAttribute("fill", isBlastHit ? "#fecaca" : isCascade ? "#fdba74" : "#bae6fd");
    label.setAttribute("font-size", "9");
    label.setAttribute("font-weight", "700");
    label.setAttribute("text-anchor", "middle");
    label.textContent = pillText;
    wrap.appendChild(label);

    labelLayer.appendChild(wrap);
  });
}

// --- Minimap ---
function drawMinimap() {
  minimapCtx.clearRect(0, 0, minimap.width, minimap.height);
  if (!cardMap.size) return;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  cardMap.forEach((c) => {
    minX = Math.min(minX, c.offsetLeft);
    minY = Math.min(minY, c.offsetTop);
    maxX = Math.max(maxX, c.offsetLeft + c.offsetWidth);
    maxY = Math.max(maxY, c.offsetTop + c.offsetHeight);
  });

  const pad = 10;
  const w = Math.max(200, maxX - minX);
  const h = Math.max(150, maxY - minY);
  const scale = Math.min((minimap.width - pad * 2) / w, (minimap.height - pad * 2) / h);
  const padX = (minimap.width - w * scale) / 2;
  const padY = (minimap.height - h * scale) / 2;
  minimapBounds = { minX, minY, scale, padX, padY };

  currentData.tables.forEach((t) => {
    const c = cardMap.get(t.id);
    if (!c) return;
    minimapCtx.fillStyle = tableColors.get(t.id) || getSchemaColor(t.schema);
    minimapCtx.globalAlpha = 0.8;
    minimapCtx.fillRect(
      padX + (c.offsetLeft - minX) * scale,
      padY + (c.offsetTop - minY) * scale,
      Math.max(4, c.offsetWidth * scale),
      Math.max(4, c.offsetHeight * scale)
    );
  });

  const vr = viewport.getBoundingClientRect();
  minimapCtx.globalAlpha = 1;
  minimapCtx.strokeStyle = "#f8fafc";
  minimapCtx.lineWidth = 1.2;
  minimapCtx.strokeRect(
    padX + (-panX / zoom - minX) * scale,
    padY + (-panY / zoom - minY) * scale,
    (vr.width / zoom) * scale,
    (vr.height / zoom) * scale
  );
}

// --- Pure Vector SVG (with Crow's Foot + Top Labels) & 2x PNG & Mermaid ---
function buildPureSvgString() {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  cardMap.forEach((c) => {
    minX = Math.min(minX, c.offsetLeft);
    minY = Math.min(minY, c.offsetTop);
    maxX = Math.max(maxX, c.offsetLeft + c.offsetWidth);
    maxY = Math.max(maxY, c.offsetTop + c.offsetHeight);
  });

  const pad = 65;
  const vx = minX - pad, vy = minY - pad;
  const vw = maxX - minX + pad * 2, vh = maxY - minY + pad * 2;

  const edgeParts = [];
  const labelParts = [];

  currentData.relations.forEach((rel) => {
    if (rel.broken) return;
    const g = computeEdgeGeometry(rel);
    if (!g) return;
    const isCascade = rel.onDelete.includes("CASCADE");
    const theme = isCascade ? "orange" : "blue";
    const stroke = isCascade ? "#f97316" : "#38bdf8";
    const startMarker = rel.cardinality === "1:1" ? `url(#exp-one-start-${theme})` : `url(#exp-many-${theme})`;

    edgeParts.push(
      `<path d="M ${g.x1} ${g.fY} C ${g.cx1} ${g.fY}, ${g.cx2} ${g.tY}, ${g.x2} ${g.tY}" stroke="${stroke}" stroke-width="2" fill="none" marker-start="${startMarker}" marker-end="url(#exp-one-end-${theme})" />`
    );

    const shortDel = rel.onDelete ? rel.onDelete.replace(/^ON DELETE\s+/i, "") : "";
    const txt = shortDel ? `${rel.cardinality} · ${shortDel}` : rel.cardinality;
    const pw = txt.length * 5.8 + 14;
    labelParts.push(
      `<rect x="${g.midX - pw / 2}" y="${g.midY - 9}" width="${pw}" height="18" rx="9" fill="#0f172a" stroke="${stroke}" />`,
      `<text x="${g.midX}" y="${g.midY + 3.4}" fill="${isCascade ? "#fdba74" : "#bae6fd"}" font-family="sans-serif" font-size="9" font-weight="700" text-anchor="middle">${escapeXml(txt)}</text>`
    );
  });

  const cardParts = [];
  currentData.tables.forEach((tbl) => {
    const c = cardMap.get(tbl.id);
    if (!c) return;
    const x = c.offsetLeft, y = c.offsetTop, w = c.offsetWidth, h = c.offsetHeight;
    const hdrColor = tableColors.get(tbl.id) || (tbl.isView ? "#3b1d5a" : "#334155");

    cardParts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="#1e293b" stroke="${tbl.isView ? "#a855f7" : "#475569"}" stroke-width="1.5" />`,
      `<rect x="${x}" y="${y}" width="${w}" height="32" rx="7" fill="${hdrColor}" />`,
      `<text x="${x + 12}" y="${y + 20}" fill="#f8fafc" font-family="sans-serif" font-size="12.5" font-weight="700">${escapeXml(tbl.id)}${tbl.rlsEnabled ? " [RLS]" : ""}</text>`
    );

    let ry = y + 32;
    tbl.columns.forEach((col) => {
      cardParts.push(`<line x1="${x}" y1="${ry}" x2="${x + w}" y2="${ry}" stroke="#334155" />`);
      const prefix = [col.pk ? "PK" : "", col.fk ? "FK" : "", col.unique && !col.pk ? "UQ" : ""].filter(Boolean).join("/");
      const label = (prefix ? `[${prefix}] ` : "") + col.name + (col.notNull ? " *" : "");
      cardParts.push(
        `<text x="${x + 12}" y="${ry + 17}" fill="#e2e8f0" font-family="sans-serif" font-size="11.5">${escapeXml(label)}</text>`,
        `<text x="${x + w - 12}" y="${ry + 17}" fill="#94a3b8" font-family="monospace" font-size="10.5" text-anchor="end">${escapeXml(col.type)}</text>`
      );
      ry += 25;
    });
  });

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(vw)}" height="${Math.ceil(vh)}" viewBox="${vx} ${vy} ${vw} ${vh}">`,
    buildMarkerDefs("exp-"),
    `<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#0f172a" />`,
    ...edgeParts,
    ...cardParts,
    ...labelParts,
    `</svg>`
  ].join("\n");

  return { svg, width: Math.ceil(vw), height: Math.ceil(vh) };
}

function exportPureSvg() {
  const { svg } = buildPureSvgString();
  vscode.postMessage({ type: "exportFile", format: "svg", content: svg });
}

function exportHighResPng() {
  const { svg, width, height } = buildPureSvgString();
  const img = new Image();
  img.onload = () => {
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0);
    vscode.postMessage({
      type: "exportFile",
      format: "png",
      content: canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "")
    });
  };
  img.onerror = () => showToast("PNG rendering failed.", true);
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function generateMermaid(data) {
  const lines = ["erDiagram"];
  data.tables.forEach((t) => {
    const safeName = t.id.replace(/[^A-Za-z0-9_]/g, "_");
    lines.push(`    ${safeName} {`);
    t.columns.forEach((c) => {
      const safeType = c.type.replace(/\s+/g, "_").replace(/[(),]/g, "");
      const keys = [c.pk ? "PK" : "", c.fk ? "FK" : "", c.unique ? "UK" : ""].filter(Boolean).join(",");
      lines.push(`        ${safeType} ${c.name}${keys ? " " + keys : ""}`);
    });
    lines.push("    }");
  });
  data.relations.forEach((r) => {
    if (r.broken) return;
    const a = r.toId.replace(/[^A-Za-z0-9_]/g, "_");
    const b = r.fromId.replace(/[^A-Za-z0-9_]/g, "_");
    const relSym = r.cardinality === "1:1" ? "||--||" : "||--o{";
    lines.push(`    ${a} ${relSym} ${b} : "${r.fromCol}"`);
  });
  return lines.join("\n");
}

vscode.postMessage({ type: "ready" });