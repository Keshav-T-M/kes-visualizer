(function () {
  const toolbarLeft = document.querySelector(".toolbar-left");
  const toolbarRight = document.querySelector(".toolbar-right");
  const viewport = document.getElementById("viewport");
  const btnSaveLayout = document.getElementById("btnSaveLayout");
  const btnAddTable = document.getElementById("btnAddTable");
  const btnImportDb = document.getElementById("btnImportDb");

  // 1. Inject Mode Pill into left toolbar
  const modePill = document.createElement("span");
  modePill.id = "p1ModePill";
  modePill.className = "mode-pill hidden";
  toolbarLeft.appendChild(modePill);

  // 2. Inject Pillar 1 Buttons before Save Layout
  const btnDiagnostics = document.createElement("button");
  btnDiagnostics.id = "btnP1Diag";
  btnDiagnostics.type = "button";
  btnDiagnostics.className = "toggle-btn hidden";
  btnDiagnostics.title = "Inspect skipped dump artifacts & unsupported SQL objects";

  const btnLayoutDiff = document.createElement("button");
  btnLayoutDiff.id = "btnP1LayoutDiff";
  btnLayoutDiff.type = "button";
  btnLayoutDiff.textContent = "Layout Diff";
  btnLayoutDiff.title = "View human-readable layout changes & recovery status";

  const btnConvertKes = document.createElement("button");
  btnConvertKes.id = "btnP1ConvertKes";
  btnConvertKes.type = "button";
  btnConvertKes.className = "accent-btn hidden";
  btnConvertKes.textContent = "Convert → .kes";
  btnConvertKes.title = "Save a native .kes copy while preserving the original file";

  toolbarRight.insertBefore(btnDiagnostics, btnSaveLayout);
  toolbarRight.insertBefore(btnLayoutDiff, btnSaveLayout);
  toolbarRight.insertBefore(btnConvertKes, btnSaveLayout);

  // 3. Inject Pillar 1 Modal (shared by Diagnostics & Layout Diff)
  const p1Modal = document.createElement("div");
  p1Modal.id = "p1Modal";
  p1Modal.className = "modal hidden";
  p1Modal.innerHTML = `
    <div class="modal-card modal-wide">
      <div class="panel-header">
        <strong id="p1ModalTitle">Diagnostics</strong>
        <button id="btnCloseP1Modal" type="button">✕</button>
      </div>
      <div id="p1ModalBody" class="modal-body"></div>
    </div>
  `;
  viewport.appendChild(p1Modal);

  const p1Title = document.getElementById("p1ModalTitle");
  const p1Body = document.getElementById("p1ModalBody");
  document.getElementById("btnCloseP1Modal").addEventListener("click", () => {
    p1Modal.classList.add("hidden");
  });

  let latestDiagnostics = [];

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  btnDiagnostics.addEventListener("click", () => {
    p1Title.textContent = `Import Diagnostics (${latestDiagnostics.length} items)`;
    p1Body.innerHTML = latestDiagnostics.length
      ? latestDiagnostics
          .map(
            (d) => `
          <div class="diag-item">
            <span class="diag-tag ${esc(d.category)}">${esc(d.category.replace(/_/g, " "))}</span>
            <span>${esc(d.summary)}</span>
          </div>`
          )
          .join("")
      : `<div class="hint">No skipped statements or warnings.</div>`;
    p1Modal.classList.remove("hidden");
  });

  btnLayoutDiff.addEventListener("click", () => {
    vscode.postMessage({ type: "requestLayoutDiff" });
  });

  btnConvertKes.addEventListener("click", () => {
    vscode.postMessage({ type: "convertToKes" });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;

    if (msg?.type === "schemaUpdate") {
      const data = msg.payload || {};
      latestDiagnostics = Array.isArray(data.diagnostics) ? data.diagnostics : [];

      // Diagnostics badge
      if (latestDiagnostics.length > 0) {
        btnDiagnostics.textContent = `Diagnostics (${latestDiagnostics.length})`;
        btnDiagnostics.classList.remove("hidden");
      } else {
        btnDiagnostics.classList.add("hidden");
      }

      // Mode pills & Read-Only controls
      const isExisting = data.sourceMode === "existing";
      const isReadOnly = Boolean(data.readOnly);

      btnConvertKes.classList.toggle("hidden", !isExisting);
      btnAddTable.disabled = isReadOnly;
      btnAddTable.style.opacity = isReadOnly ? "0.45" : "1";
      btnImportDb.disabled = isReadOnly;
      btnImportDb.style.opacity = isReadOnly ? "0.45" : "1";

      if (isReadOnly) {
        modePill.textContent = data.sidecarActive ? "READ-ONLY · .kes.json" : "READ-ONLY";
        modePill.className = "mode-pill readonly";
        btnSaveLayout.title = "Save layout to optional .kes.json sidecar (source stays read-only)";
      } else if (isExisting) {
        modePill.textContent = data.sidecarActive ? "SIDECAR .kes.json" : "EXISTING SOURCE";
        modePill.className = data.sidecarActive ? "mode-pill sidecar" : "mode-pill existing";
        btnSaveLayout.title = "Save layout to .kes.json sidecar (original SQL/ORM file stays clean)";
      } else {
        modePill.className = "mode-pill hidden";
        btnSaveLayout.title = "Save deterministic layout inside .kes file";
      }
    } else if (msg?.type === "layoutDiffResult") {
      const { diff, recovery, gitNote } = msg.payload;
      p1Title.textContent = "KES Layout Diff & Recovery";

      const parts = [];
      if (gitNote) parts.push(`<p class="hint">${esc(gitNote)}</p>`);
      if (recovery && recovery.warning) {
        parts.push(`<div class="diag-item"><span class="diag-tag unsupported_object">Recovery</span>${esc(recovery.warning)}</div>`);
      }

      if (!diff.hasChanges) {
        parts.push(`<div class="hint">No layout differences compared to Git HEAD.</div>`);
      } else {
        diff.tableChanges.forEach((tc) => {
          const lines = [`<div class="layout-diff-table">Table: ${esc(tc.table)}</div>`];
          if (tc.position) {
            const f = tc.position.from ? `(${tc.position.from[0]}, ${tc.position.from[1]})` : "none";
            const t = tc.position.to ? `(${tc.position.to[0]}, ${tc.position.to[1]})` : "removed";
            lines.push(`<div>  Position: ${f} → ${t}</div>`);
          }
          if (tc.lock) {
            lines.push(`<div>  Lock: ${tc.lock.from ? "locked" : "unlocked"} → ${tc.lock.to ? "locked" : "unlocked"}</div>`);
          }
          if (tc.color) {
            lines.push(`<div>  Color: ${esc(tc.color.from)} → ${esc(tc.color.to)}</div>`);
          }
          parts.push(`<div class="layout-diff-row">${lines.join("")}</div>`);
        });
        if (diff.notesSummary) {
          parts.push(
            `<div class="layout-diff-row">Sticky Notes: ${diff.notesSummary.fromCount} → ${diff.notesSummary.toCount}</div>`
          );
        }
      }

      p1Body.innerHTML = parts.join("");
      p1Modal.classList.remove("hidden");
    }
  });
})();