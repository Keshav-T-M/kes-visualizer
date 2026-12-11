(function () {
  const toolbarRight = document.querySelector(".toolbar-right");
  const btnGitDiff = document.getElementById("btnGitDiff");
  const viewport = document.getElementById("viewport");
  const importDialectSelect = document.getElementById("importDialectSelect");
  const importQueryPreview = document.getElementById("importQueryPreview");
  const importResultInput = document.getElementById("importResultInput");
  const importModal = document.getElementById("importModal");

  let latestSchema = null;
  let latestPrMd = "";
  let latestDocsContent = "";
  let latestDocsFmt = "md";

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 1. Add "Supabase database.types.ts" directly into existing Import DB modal
  const tsImportOpt = document.createElement("option");
  tsImportOpt.value = "supabase_types";
  tsImportOpt.textContent = "Supabase database.types.ts";
  importDialectSelect.appendChild(tsImportOpt);

  importDialectSelect.addEventListener("change", () => {
    if (importDialectSelect.value === "supabase_types") {
      importQueryPreview.textContent =
        "// Run locally or copy your existing database.types.ts:\n" +
        "npx supabase gen types typescript --local > database.types.ts\n" +
        "// Then paste the full TypeScript file below to generate a cross-schema .kes file.";
    }
  });

  // Intercept Import DB buttons cleanly in capture phase when supabase_types is selected
  ["btnImportReplace", "btnImportNewFile"].forEach((btnId) => {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.addEventListener(
      "click",
      (e) => {
        if (importDialectSelect.value !== "supabase_types") return;
        e.stopImmediatePropagation();
        const tsText = importResultInput.value.trim();
        if (!tsText) return;
        importModal.classList.add("hidden");
        importResultInput.value = "";
        vscode.postMessage({
          type: "importSupabaseTypes",
          tsText,
          replaceCurrent: btnId === "btnImportReplace"
        });
      },
      true
    );
  });

  // 2. Inject "📋 Review & Docs" Button on Toolbar
  const btnReviewHub = document.createElement("button");
  btnReviewHub.id = "btnP3Hub";
  btnReviewHub.type = "button";
  btnReviewHub.className = "accent-btn";
  btnReviewHub.textContent = "📋 Review & Docs";
  btnReviewHub.title = "TS Drift, ORM Drift, PR Schema Review, Data Dictionary & Query Impact";
  toolbarRight.insertBefore(btnReviewHub, btnGitDiff);

  // 3. Inject Pillar 3 Hub Modal
  const p3Modal = document.createElement("div");
  p3Modal.id = "p3Modal";
  p3Modal.className = "modal hidden";
  p3Modal.innerHTML = `
    <div class="modal-card modal-wide">
      <div class="panel-header">
        <strong>📋 Consistency, PR Review, Docs & Impact Suite</strong>
        <button id="btnCloseP3" type="button">✕</button>
      </div>
      <div class="tabs" id="p3Tabs">
        <button class="tab-btn active" data-p3tab="ts">TS Drift</button>
        <button class="tab-btn" data-p3tab="pr">PR Schema Review</button>
        <button class="tab-btn" data-p3tab="docs">Data Dictionary</button>
        <button class="tab-btn" data-p3tab="impact">Query Impact</button>
        <button class="tab-btn" data-p3tab="rename">Rename Scanner</button>
        <button class="tab-btn" data-p3tab="orm">ORM Drift</button>
      </div>

      <!-- Tab 1: TypeScript-to-Schema Drift -->
      <div id="p3-tab-ts" class="tab-pane">
        <div class="form-row">
          <button id="btnP3PickTs" type="button" class="primary">Pick database.types.ts File...</button>
          <button id="btnP3RunPastedTs" type="button">Compare Pasted TS Below</button>
        </div>
        <textarea id="p3TsPaste" rows="4" placeholder="Or paste database.types.ts content here..."></textarea>
        <div id="p3TsResults" class="p3-list">
          <div class="hint">Compare your SQL/.kes schema against Supabase database.types.ts to detect missing tables, columns, nullability mismatches, and stale Relationships.</div>
        </div>
      </div>

      <!-- Tab 2: PR Schema Review Markdown -->
      <div id="p3-tab-pr" class="tab-pane hidden">
        <div class="form-row">
          <button id="btnP3GenPr" type="button" class="primary">Generate PR Schema Review</button>
        </div>
        <pre id="p3PrOutput">Click "Generate PR Schema Review" to build a GitHub PR-ready review report.</pre>
        <div class="modal-actions">
          <button id="btnP3CopyPr" type="button" class="primary">Copy Markdown</button>
          <button id="btnP3SavePr" type="button">Save .md</button>
        </div>
      </div>

      <!-- Tab 3: Data Dictionary (MD & Static HTML) -->
      <div id="p3-tab-docs" class="tab-pane hidden">
        <div class="form-row">
          <button id="btnP3PrevMd" type="button" class="toggle-btn active">Preview Markdown</button>
          <button id="btnP3SaveMd" type="button">Save Markdown (.md)</button>
          <button id="btnP3SaveHtml" type="button" class="primary">Export Searchable HTML Dictionary</button>
        </div>
        <pre id="p3DocsOutput">Loading preview...</pre>
        <div class="modal-actions">
          <button id="btnP3CopyDocs" type="button" class="primary">Copy Markdown</button>
        </div>
      </div>

      <!-- Tab 4: Static Query Impact Analyzer -->
      <div id="p3-tab-impact" class="tab-pane hidden">
        <textarea id="p3QueryInput" rows="4" placeholder="Paste any SELECT, INSERT, UPDATE, or DELETE query here...">SELECT o.id, p.username, o.total FROM public.orders o JOIN public.profiles p ON p.id = o.user_id WHERE o.total > 50;</textarea>
        <div class="form-row">
          <button id="btnP3AnalyzeQuery" type="button" class="primary">Analyze Query Impact</button>
          <button id="btnP3ClearCanvasImpact" type="button">Clear Canvas Highlight</button>
        </div>
        <div id="p3ImpactResults" class="p3-list"></div>
      </div>

      <!-- Tab 5: Column / Table Rename Impact Scanner -->
      <div id="p3-tab-rename" class="tab-pane hidden">
        <div class="form-row">
          <label>Table:</label>
          <select id="p3RenameTbl"></select>
          <label>Column (optional):</label>
          <select id="p3RenameCol"><option value="">(Entire Table)</option></select>
          <button id="btnP3ScanRename" type="button" class="primary">Scan Workspace Files</button>
        </div>
        <div id="p3RenameResults" class="p3-list">
          <div class="hint">Scans workspace .sql, .kes, .ts, .js, .py, and .prisma files for references before renaming or dropping.</div>
        </div>
      </div>

      <!-- Tab 6: ORM-vs-SQL Consistency Checker -->
      <div id="p3-tab-orm" class="tab-pane hidden">
        <div class="form-row">
          <button id="btnP3PickOrm" type="button" class="primary">Pick Prisma / Drizzle / SQLAlchemy File...</button>
        </div>
        <div id="p3OrmResults" class="p3-list">
          <div class="hint">Compare your current schema against a Prisma (.prisma), Drizzle (.ts), or SQLAlchemy (.py) model file.</div>
        </div>
      </div>
    </div>
  `;
  viewport.appendChild(p3Modal);

  function switchP3Tab(name) {
    p3Modal.querySelectorAll("[data-p3tab]").forEach((b) => b.classList.toggle("active", b.dataset.p3tab === name));
    p3Modal.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("hidden", p.id !== `p3-tab-${name}`));
    if (name === "pr") vscode.postMessage({ type: "generatePrReview" });
    if (name === "docs") vscode.postMessage({ type: "generateDocs", format: "md", saveToFile: false });
  }

  p3Modal.querySelectorAll("[data-p3tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchP3Tab(btn.dataset.p3tab));
  });

  document.getElementById("btnCloseP3").addEventListener("click", () => p3Modal.classList.add("hidden"));

  btnReviewHub.addEventListener("click", () => {
    if (!latestSchema || latestSchema.error) return;
    populateRenameSelectors();
    p3Modal.classList.remove("hidden");
  });

  // Tab Actions
  document.getElementById("btnP3PickTs").addEventListener("click", () => {
    vscode.postMessage({ type: "pickTsTypesForDrift" });
  });
  document.getElementById("btnP3RunPastedTs").addEventListener("click", () => {
    vscode.postMessage({ type: "compareTsTypesText", tsText: document.getElementById("p3TsPaste").value });
  });
  document.getElementById("btnP3GenPr").addEventListener("click", () => {
    vscode.postMessage({ type: "generatePrReview" });
  });
  document.getElementById("btnP3CopyPr").addEventListener("click", () => {
    vscode.postMessage({ type: "copyClipboard", text: latestPrMd, label: "PR Schema Review copied." });
  });
  document.getElementById("btnP3SavePr").addEventListener("click", () => {
    vscode.postMessage({ type: "exportFile", format: "md", content: latestPrMd });
  });
  document.getElementById("btnP3PrevMd").addEventListener("click", () => {
    vscode.postMessage({ type: "generateDocs", format: "md", saveToFile: false });
  });
  document.getElementById("btnP3SaveMd").addEventListener("click", () => {
    vscode.postMessage({ type: "generateDocs", format: "md", saveToFile: true });
  });
  document.getElementById("btnP3SaveHtml").addEventListener("click", () => {
    vscode.postMessage({ type: "generateDocs", format: "html", saveToFile: true });
  });
  document.getElementById("btnP3CopyDocs").addEventListener("click", () => {
    vscode.postMessage({ type: "copyClipboard", text: latestDocsContent, label: "Data Dictionary Markdown copied." });
  });
  document.getElementById("btnP3AnalyzeQuery").addEventListener("click", () => {
    vscode.postMessage({ type: "analyzeQueryImpact", query: document.getElementById("p3QueryInput").value });
  });
  document.getElementById("btnP3ClearCanvasImpact").addEventListener("click", () => {
    document.querySelectorAll(".table-card").forEach((c) => c.classList.remove("p3-query-read", "p3-query-write"));
  });
  document.getElementById("btnP3PickOrm").addEventListener("click", () => {
    vscode.postMessage({ type: "pickOrmForDrift" });
  });

  const p3RenameTbl = document.getElementById("p3RenameTbl");
  const p3RenameCol = document.getElementById("p3RenameCol");

  function populateRenameSelectors() {
    if (!latestSchema?.tables) return;
    p3RenameTbl.innerHTML = latestSchema.tables.map((t) => `<option value="${esc(t.id)}">${esc(t.id)}</option>`).join("");
    syncRenameCols();
  }

  function syncRenameCols() {
    const tbl = latestSchema?.tables?.find((t) => t.id === p3RenameTbl.value);
    p3RenameCol.innerHTML =
      `<option value="">(Entire Table)</option>` +
      (tbl ? tbl.columns.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join("") : "");
  }

  p3RenameTbl.addEventListener("change", syncRenameCols);
  document.getElementById("btnP3ScanRename").addEventListener("click", () => {
    vscode.postMessage({ type: "scanRenameImpact", tableName: p3RenameTbl.value, columnName: p3RenameCol.value });
  });

  // Handle Responses
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.type === "schemaUpdate") {
      latestSchema = msg.payload;
    } else if (msg?.type === "tsDriftResult") {
      renderTsDrift(msg.payload);
    } else if (msg?.type === "prReviewResult") {
      if (msg.payload?.error) {
        document.getElementById("p3PrOutput").textContent = `Error: ${msg.payload.error}`;
      } else {
        latestPrMd = msg.payload.markdown || "";
        document.getElementById("p3PrOutput").textContent = latestPrMd;
      }
    } else if (msg?.type === "docsResult") {
      latestDocsFmt = msg.payload.format;
      latestDocsContent = msg.payload.content;
      document.getElementById("p3DocsOutput").textContent = latestDocsContent;
    } else if (msg?.type === "queryImpactResult") {
      renderQueryImpact(msg.payload);
    } else if (msg?.type === "renameImpactResult") {
      renderRenameImpact(msg.payload);
    } else if (msg?.type === "ormDriftResult") {
      renderOrmDrift(msg.payload);
    }
  });

  function renderTsDrift(res) {
    const el = document.getElementById("p3TsResults");
    if (res?.error) {
      el.innerHTML = `<div class="issue-item error">${esc(res.error)}</div>`;
      return;
    }
    const parts = [
      `<div class="p2-verdict ${res.isDrifted ? "danger" : "ok"}">
        <span>Compared with ${esc(res.file)}</span>
        <span>${res.isDrifted ? `${res.totalDrifts} DRIFT ISSUE(S)` : "IN SYNC"}</span>
      </div>`,
      `<div class="p3-check-grid">${res.checks
        .map((c) => `<div class="p3-check-card ${esc(c.status)}"><strong>${c.status.toUpperCase()}</strong> · ${esc(c.name)}</div>`)
        .join("")}</div>`
    ];
    res.missingInTypes.forEach((t) => parts.push(`<div class="issue-item error">Missing table in TS: '${esc(t)}'</div>`));
    res.extraInTypes.forEach((t) => parts.push(`<div class="issue-item warn">Stale table in TS (absent in SQL): '${esc(t)}'</div>`));
    res.columnDrifts.forEach((d) => parts.push(`<div class="issue-item ${d.kind === "nullable_mismatch" ? "warn" : "error"}">${esc(d.detail)}</div>`));
    res.relationshipDrifts.forEach((d) => parts.push(`<div class="issue-item error">${esc(d.detail)}</div>`));
    el.innerHTML = parts.join("");
  }

  function renderQueryImpact(res) {
    const el = document.getElementById("p3ImpactResults");
    if (res?.error) {
      el.innerHTML = `<div class="issue-item error">${esc(res.error)}</div>`;
      return;
    }

    // Highlight read/write tables directly on the canvas
    document.querySelectorAll(".table-card").forEach((c) => {
      const id = c.dataset.table;
      c.classList.toggle("p3-query-read", res.readTables.includes(id));
      c.classList.toggle("p3-query-write", res.writeTables.includes(id));
    });

    const parts = [
      `<div class="p3-check-grid">
        <div class="p3-check-card pass"><strong>Operation:</strong> ${esc(res.operation)}</div>
        <div class="p3-check-card pass"><strong>Read Tables:</strong> ${esc(res.readTables.join(", ") || "None")}</div>
        <div class="p3-check-card ${res.writeTables.length ? "warn" : "pass"}"><strong>Write Tables:</strong> ${esc(res.writeTables.join(", ") || "None")}</div>
        <div class="p3-check-card pass"><strong>Views:</strong> ${esc(res.views.join(", ") || "None")}</div>
      </div>`,
      `<div class="p3-hit-row"><strong>Touched Columns:</strong> ${esc(res.touchedColumns.join(", ") || "None resolved")}</div>`
    ];

    if (res.joinPaths.length) {
      parts.push(`<div class="p3-hit-row"><strong>JOIN Paths:</strong> ${esc(res.joinPaths.join(" | "))}</div>`);
    }
    res.indexChecks.forEach((ic) => {
      parts.push(
        `<div class="issue-item ${ic.indexed ? "ok" : "warn"}">${ic.indexed ? "✅ Indexed:" : "⚠️ Unindexed filter/join column:"} ${esc(ic.column)}${ic.fixSql ? ` — <code>${esc(ic.fixSql)}</code>` : ""}</div>`
      );
    });
    if (res.affectedPolicies.length) {
      parts.push(`<div class="issue-item ok"><strong>RLS Policies Evaluated:</strong> ${res.affectedPolicies.map((p) => esc(p.name)).join(", ")}</div>`);
    }
    if (res.affectedTriggers.length) {
      parts.push(`<div class="issue-item warn"><strong>Write Triggers Fired:</strong> ${res.affectedTriggers.map((t) => `${esc(t.name)} (${esc(t.timing)} → ${esc(t.functionName)}())`).join(", ")}</div>`);
    }
    parts.push(`<div class="hint">${esc(res.note)}</div>`);
    el.innerHTML = parts.join("");
  }

  function renderRenameImpact(res) {
    const el = document.getElementById("p3RenameResults");
    const target = res.columnName ? `${res.tableName}.${res.columnName}` : res.tableName;
    if (!res.matches.length) {
      el.innerHTML = `<div class="issue-item ok">No workspace references found for '${esc(target)}' inside '${esc(res.root)}'.</div>`;
      return;
    }
    el.innerHTML =
      `<div class="hint">Found ${res.matches.length} reference(s) to '${esc(target)}' across workspace '${esc(res.root)}':</div>` +
      res.matches
        .map(
          (m) =>
            `<div class="p3-hit-row"><span class="p3-hit-file">${esc(m.file)}:${m.line}</span> — ${esc(m.preview)}</div>`
        )
        .join("");
  }

  function renderOrmDrift(res) {
    const el = document.getElementById("p3OrmResults");
    if (res?.error) {
      el.innerHTML = `<div class="issue-item error">${esc(res.error)}</div>`;
      return;
    }
    const parts = [
      `<div class="p2-verdict ${res.isDrifted ? "danger" : "ok"}">
        <span>${esc(res.baseDialect)} vs ${esc(res.ormDialect)} (${esc(res.ormFile)})</span>
        <span>${res.isDrifted ? `${res.totalDrifts} DRIFT ISSUE(S)` : "IN SYNC"}</span>
      </div>`
    ];
    res.missingInOrm.forEach((t) => parts.push(`<div class="issue-item error">Missing in ORM: table '${esc(t)}'</div>`));
    res.extraInOrm.forEach((t) => parts.push(`<div class="issue-item warn">Extra in ORM (absent in SQL): '${esc(t)}'</div>`));
    res.columnDrifts.forEach((d) => parts.push(`<div class="issue-item ${d.kind === "nullable_mismatch" ? "warn" : "error"}">${esc(d.detail)}</div>`));
    el.innerHTML = parts.join("");
  }
})();