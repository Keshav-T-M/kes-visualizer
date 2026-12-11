(function () {
  const queryModal = document.getElementById("queryModal");
  if (!queryModal) return;

  const tabsBar = queryModal.querySelector(".tabs");
  const modalCard = queryModal.querySelector(".modal-card");
  let latestSchema = null;
  let lastMigRollback = "";

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 1. Append 2 New Tabs to the Existing Fast Query Studio
  const tabMigBtn = document.createElement("button");
  tabMigBtn.className = "tab-btn";
  tabMigBtn.dataset.tab = "p6mig";
  tabMigBtn.textContent = "Safe Migrations";

  const tabOpsBtn = document.createElement("button");
  tabOpsBtn.className = "tab-btn";
  tabOpsBtn.dataset.tab = "p6ops";
  tabOpsBtn.textContent = "Backfill · API · Tests";

  tabsBar.appendChild(tabMigBtn);
  tabsBar.appendChild(tabOpsBtn);

  // 2. Tab Pane A: Safe Phased Migration Helpers (Item 24)
  const paneMig = document.createElement("div");
  paneMig.id = "tab-p6mig";
  paneMig.className = "tab-pane hidden";
  paneMig.innerHTML = `
    <div class="form-row">
      <label>Helper:</label>
      <select id="p6MigKind">
        <option value="not_null">Phased NOT NULL (Zero-Downtime)</option>
        <option value="enum">Safe ENUM Modification</option>
        <option value="staged_constraint">Staged Constraint Validation</option>
      </select>
      <label id="p6MigTblLbl">Table:</label>
      <select id="p6MigTable"></select>
      <label id="p6MigColLbl">Column:</label>
      <select id="p6MigCol"></select>
    </div>

    <div id="p6MigOptNotNull" class="form-row">
      <label>Backfill / Default Value:</label>
      <input id="p6NotNullDef" placeholder="Auto-detected from type (e.g. 'active' or 0)" style="flex:1" />
    </div>

    <div id="p6MigOptEnum" class="form-row hidden">
      <label>Enum:</label>
      <input id="p6EnumName" placeholder="order_status" style="width:135px" />
      <select id="p6EnumAction">
        <option value="add">Add Value</option>
        <option value="rename">Rename Value</option>
        <option value="remove">Remove Value (Swap Type)</option>
      </select>
      <input id="p6EnumOld" placeholder="Old value" style="width:110px" />
      <input id="p6EnumNew" placeholder="New value" style="width:110px" />
    </div>

    <div id="p6MigOptCon" class="form-row hidden">
      <select id="p6ConKind">
        <option value="fk">Foreign Key (NOT VALID → VALIDATE)</option>
        <option value="check">CHECK Constraint (NOT VALID → VALIDATE)</option>
        <option value="unique">UNIQUE (CONCURRENTLY → USING INDEX)</option>
      </select>
      <select id="p6ConRefTbl" title="Referenced parent table"></select>
      <input id="p6ConExpr" placeholder="CHECK expr (e.g. total >= 0)" class="hidden" style="flex:1" />
    </div>

    <div id="p6MigNotes" class="hint-list"></div>
    <pre id="p6MigOutput">Select options above to generate a safe phased migration.</pre>
    <div id="p6RollbackWrap" class="hidden">
      <div class="field-lbl" style="margin-bottom:4px">Reviewed Rollback SQL:</div>
      <pre id="p6MigRollback" class="compact-pre"></pre>
    </div>
    <div class="modal-actions">
      <button id="btnP6CopyRollback" type="button">Copy Rollback</button>
      <button id="btnP6SaveMig" type="button">Save .sql</button>
      <button id="btnP6CopyMig" type="button" class="primary">Copy Migration SQL</button>
    </div>
  `;

  // 3. Tab Pane B: Resumable Backfill, PostgREST API & Constraint/RLS Tests (Item 25)
  const paneOps = document.createElement("div");
  paneOps.id = "tab-p6ops";
  paneOps.className = "tab-pane hidden";
  paneOps.innerHTML = `
    <div class="form-row">
      <label>Generator:</label>
      <select id="p6OpsKind">
        <option value="backfill">Resumable Batched Backfill SQL</option>
        <option value="postgrest">Supabase / PostgREST API Queries</option>
        <option value="tests">Constraint & RLS Tests (pgTAP / SQL)</option>
      </select>
      <label>Table:</label>
      <select id="p6OpsTable"></select>
    </div>

    <div id="p6OpsBackfillRow" class="form-row">
      <label>Target Col:</label>
      <select id="p6OpsCol"></select>
      <label>Value:</label>
      <input id="p6BackfillVal" placeholder="Auto default" style="width:140px" />
      <label>Batch Size:</label>
      <input id="p6BatchSize" type="number" value="1000" min="100" max="50000" style="width:82px" />
    </div>

    <div id="p6OpsTestRow" class="form-row hidden">
      <label>Test Format:</label>
      <select id="p6TestFmt">
        <option value="pgtap">pgTAP (supabase test db / pg_prove)</option>
        <option value="sql">Standalone Transactional SQL (zero extensions)</option>
      </select>
    </div>

    <div id="p6OpsNotes" class="hint-list"></div>
    <pre id="p6OpsOutput">Select a generator above.</pre>
    <div class="modal-actions">
      <button id="btnP6SaveOps" type="button">Save File</button>
      <button id="btnP6CopyOps" type="button" class="primary">Copy Output</button>
    </div>
  `;

  modalCard.appendChild(paneMig);
  modalCard.appendChild(paneOps);

  // Scoped tab switching inside #queryModal
  function activateP6Tab(tabName) {
    queryModal.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
    queryModal.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${tabName}`));
    if (tabName === "p6mig") requestMigGen();
    if (tabName === "p6ops") requestOpsGen();
  }

  tabMigBtn.addEventListener("click", () => activateP6Tab("p6mig"));
  tabOpsBtn.addEventListener("click", () => activateP6Tab("p6ops"));

  // Controls
  const migKind = document.getElementById("p6MigKind");
  const migTable = document.getElementById("p6MigTable");
  const migCol = document.getElementById("p6MigCol");
  const conKind = document.getElementById("p6ConKind");
  const conRefTbl = document.getElementById("p6ConRefTbl");
  const conExpr = document.getElementById("p6ConExpr");

  const opsKind = document.getElementById("p6OpsKind");
  const opsTable = document.getElementById("p6OpsTable");
  const opsCol = document.getElementById("p6OpsCol");

  function fillCols(tableId, selectEl) {
    const tbl = (latestSchema?.tables || []).find((t) => t.id === tableId);
    selectEl.innerHTML = tbl
      ? tbl.columns.map((c) => `<option value="${esc(c.name)}">${esc(c.name)} (${esc(c.type)})</option>`).join("")
      : "";
  }

  function populateControls() {
    if (!latestSchema || latestSchema.error) return;
    const nonViews = (latestSchema.tables || []).filter((t) => !t.isView);
    const tblOpts = nonViews.map((t) => `<option value="${esc(t.id)}">${esc(t.id)}</option>`).join("");

    migTable.innerHTML = tblOpts;
    conRefTbl.innerHTML = tblOpts;
    opsTable.innerHTML = tblOpts;

    if (nonViews[0]) {
      fillCols(nonViews[0].id, migCol);
      fillCols(nonViews[0].id, opsCol);
      if (nonViews[1]) conRefTbl.value = nonViews[1].id;
    }

    const firstEnum = latestSchema.enums?.[0];
    if (firstEnum) {
      document.getElementById("p6EnumName").value = firstEnum.name;
      document.getElementById("p6EnumOld").value = firstEnum.values[firstEnum.values.length - 1] || "";
    }
  }

  function syncMigSubRows() {
    const k = migKind.value;
    document.getElementById("p6MigOptNotNull").classList.toggle("hidden", k !== "not_null");
    document.getElementById("p6MigOptEnum").classList.toggle("hidden", k !== "enum");
    document.getElementById("p6MigOptCon").classList.toggle("hidden", k !== "staged_constraint");
    document.getElementById("p6MigTblLbl").classList.toggle("hidden", k === "enum");
    migTable.classList.toggle("hidden", k === "enum");
    document.getElementById("p6MigColLbl").classList.toggle("hidden", k === "enum");
    migCol.classList.toggle("hidden", k === "enum");

    const ck = conKind.value;
    conRefTbl.classList.toggle("hidden", ck !== "fk");
    conExpr.classList.toggle("hidden", ck !== "check");
  }

  function syncOpsSubRows() {
    const k = opsKind.value;
    document.getElementById("p6OpsBackfillRow").classList.toggle("hidden", k !== "backfill");
    document.getElementById("p6OpsTestRow").classList.toggle("hidden", k !== "tests");
  }

  function requestMigGen() {
    if (!latestSchema || latestSchema.error) return;
    syncMigSubRows();
    const k = migKind.value;
    let opts = {};
    if (k === "not_null") {
      opts = { tableId: migTable.value, columnName: migCol.value, defaultValue: document.getElementById("p6NotNullDef").value };
    } else if (k === "enum") {
      opts = {
        enumName: document.getElementById("p6EnumName").value,
        action: document.getElementById("p6EnumAction").value,
        oldValue: document.getElementById("p6EnumOld").value,
        newValue: document.getElementById("p6EnumNew").value
      };
    } else {
      opts = {
        tableId: migTable.value,
        columnName: migCol.value,
        kind: conKind.value,
        refTable: conRefTbl.value,
        checkExpr: conExpr.value
      };
    }
    vscode.postMessage({ type: "generatePillar6", target: "mig", kind: k, opts });
  }

  function requestOpsGen() {
    if (!latestSchema || latestSchema.error) return;
    syncOpsSubRows();
    const k = opsKind.value;
    let opts = { tableId: opsTable.value };
    if (k === "backfill") {
      opts.columnName = opsCol.value;
      opts.valueExpr = document.getElementById("p6BackfillVal").value;
      opts.batchSize = document.getElementById("p6BatchSize").value;
    } else if (k === "tests") {
      opts.framework = document.getElementById("p6TestFmt").value;
    }
    vscode.postMessage({ type: "generatePillar6", target: "ops", kind: k, opts });
  }

  migTable.addEventListener("change", () => { fillCols(migTable.value, migCol); requestMigGen(); });
  [migKind, migCol, conKind, conRefTbl, document.getElementById("p6EnumAction")].forEach((el) => el.addEventListener("change", requestMigGen));
  ["p6NotNullDef", "p6EnumName", "p6EnumOld", "p6EnumNew", "p6ConExpr"].forEach((id) =>
    document.getElementById(id).addEventListener("input", requestMigGen)
  );

  opsTable.addEventListener("change", () => { fillCols(opsTable.value, opsCol); requestOpsGen(); });
  [opsKind, opsCol, document.getElementById("p6TestFmt")].forEach((el) => el.addEventListener("change", requestOpsGen));
  ["p6BackfillVal", "p6BatchSize"].forEach((id) => document.getElementById(id).addEventListener("input", requestOpsGen));

  // Copy & Save Actions
  document.getElementById("btnP6CopyMig").addEventListener("click", () => {
    vscode.postMessage({ type: "copyClipboard", text: document.getElementById("p6MigOutput").textContent, label: "Safe migration SQL copied." });
  });
  document.getElementById("btnP6CopyRollback").addEventListener("click", () => {
    vscode.postMessage({ type: "copyClipboard", text: lastMigRollback, label: "Rollback SQL copied." });
  });
  document.getElementById("btnP6SaveMig").addEventListener("click", () => {
    const body = document.getElementById("p6MigOutput").textContent + (lastMigRollback ? `\n\n/* === ROLLBACK ===\n${lastMigRollback}\n*/\n` : "");
    vscode.postMessage({ type: "exportFile", format: "sql", content: body });
  });
  document.getElementById("btnP6CopyOps").addEventListener("click", () => {
    vscode.postMessage({ type: "copyClipboard", text: document.getElementById("p6OpsOutput").textContent, label: "Generated code copied." });
  });
  document.getElementById("btnP6SaveOps").addEventListener("click", () => {
    const fmt = opsKind.value === "postgrest" ? "ts" : "sql";
    vscode.postMessage({ type: "exportFile", format: fmt, content: document.getElementById("p6OpsOutput").textContent });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.type === "schemaUpdate") {
      latestSchema = msg.payload;
      populateControls();
    } else if (msg?.type === "pillar6Result") {
      const p = msg.payload || {};
      const notesHtml = (p.notes || []).map((n) => `<span class="hint-chip">${esc(n)}</span>`).join("");

      if (p.target === "mig") {
        document.getElementById("p6MigOutput").textContent = p.error ? `-- Error: ${p.error}` : p.code || "";
        document.getElementById("p6MigNotes").innerHTML = notesHtml;
        lastMigRollback = p.rollback || "";
        document.getElementById("p6MigRollback").textContent = lastMigRollback;
        document.getElementById("p6RollbackWrap").classList.toggle("hidden", !lastMigRollback);
      } else if (p.target === "ops") {
        document.getElementById("p6OpsOutput").textContent = p.error ? `-- Error: ${p.error}` : p.code || "";
        document.getElementById("p6OpsNotes").innerHTML = notesHtml;
      }
    }
  });
})();