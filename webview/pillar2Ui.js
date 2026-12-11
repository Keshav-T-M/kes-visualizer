(function () {
  const toolbarRight = document.querySelector(".toolbar-right");
  const rlsRoleSelect = document.getElementById("rlsRoleSelect");
  const viewport = document.getElementById("viewport");
  const nodeLayer = document.getElementById("nodeLayer");
  const btnOpenMigration = document.getElementById("btnOpenMigration");
  const codeModal = document.getElementById("codeModal");
  const codeModalRisks = document.getElementById("codeModalRisks");

  let latestSchema = null;
  let latestGitDiff = null;

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 1. Add "🛡️ Permissions" button next to RLS Sim
  const btnPerms = document.createElement("button");
  btnPerms.id = "btnP2Perms";
  btnPerms.type = "button";
  btnPerms.textContent = "🛡️ Permissions";
  btnPerms.title = "Effective Permission Analyzer (GRANT + RLS + Column-Level Security)";
  rlsRoleSelect.insertAdjacentElement("afterend", btnPerms);

  // 2. Inject Migration Trust Status Bar inside #codeModal (right before #codeModalRisks)
  const trustBar = document.createElement("div");
  trustBar.id = "p2TrustBar";
  trustBar.className = "p2-trust-bar hidden";
  codeModalRisks.parentNode.insertBefore(trustBar, codeModalRisks);

  // 3. Inject Effective Permission Analyzer Modal
  const permModal = document.createElement("div");
  permModal.id = "p2PermModal";
  permModal.className = "modal hidden";
  permModal.innerHTML = `
    <div class="modal-card modal-wide">
      <div class="panel-header">
        <strong>🛡️ Effective Permission Analyzer (GRANT + RLS + Columns)</strong>
        <button id="btnCloseP2Perm" type="button">✕</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <label>Table:</label>
          <select id="p2TableSelect"></select>
          <label>Role:</label>
          <select id="p2RoleSelect"></select>
          <label>Operation:</label>
          <select id="p2OpSelect">
            <option value="SELECT">SELECT</option>
            <option value="INSERT">INSERT</option>
            <option value="UPDATE">UPDATE</option>
            <option value="DELETE">DELETE</option>
          </select>
          <label title="Assume Supabase default public schema GRANTs to anon/authenticated/service_role">
            <input id="p2SupabaseDef" type="checkbox" checked /> Supabase Defaults
          </label>
        </div>
        <div id="p2ResultArea" class="p2-step-list">
          <div class="hint">Select a table, role, and operation to trace effective PostgreSQL authorization.</div>
        </div>
      </div>
    </div>
  `;
  viewport.appendChild(permModal);

  const p2TableSel = document.getElementById("p2TableSelect");
  const p2RoleSel = document.getElementById("p2RoleSelect");
  const p2OpSel = document.getElementById("p2OpSelect");
  const p2SupaDef = document.getElementById("p2SupabaseDef");
  const p2ResultArea = document.getElementById("p2ResultArea");

  document.getElementById("btnCloseP2Perm").addEventListener("click", () => {
    permModal.classList.add("hidden");
  });

  function requestAnalysis() {
    if (!latestSchema || latestSchema.error || !p2TableSel.value) return;
    vscode.postMessage({
      type: "analyzePermissions",
      tableId: p2TableSel.value,
      role: p2RoleSel.value,
      operation: p2OpSel.value,
      assumeSupabaseDefaults: p2SupaDef.checked
    });
  }

  [p2TableSel, p2RoleSel, p2OpSel, p2SupaDef].forEach((el) => {
    el.addEventListener("change", requestAnalysis);
  });

  function openPermissionAnalyzer(preselectTableId) {
    if (!latestSchema || latestSchema.error || !latestSchema.tables?.length) return;

    p2TableSel.innerHTML = latestSchema.tables
      .map((t) => `<option value="${esc(t.id)}">${esc(t.id)}${t.isView ? " (VIEW)" : ""}</option>`)
      .join("");
    if (preselectTableId && latestSchema.tables.some((t) => t.id === preselectTableId)) {
      p2TableSel.value = preselectTableId;
    }

    const roles = latestSchema.availableRoles || ["anon", "authenticated", "service_role", "postgres"];
    const prevRole = p2RoleSel.value;
    p2RoleSel.innerHTML = roles.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join("");
    p2RoleSel.value = roles.includes(prevRole) ? prevRole : "authenticated";

    permModal.classList.remove("hidden");
    requestAnalysis();
  }

  btnPerms.addEventListener("click", () => openPermissionAnalyzer(null));

  // 4. Right-Click Context Menu on Table Cards
  const ctxMenu = document.createElement("div");
  ctxMenu.className = "p2-ctx-menu hidden";
  document.body.appendChild(ctxMenu);

  function hideCtxMenu() {
    ctxMenu.classList.add("hidden");
  }

  window.addEventListener("click", hideCtxMenu);
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") hideCtxMenu(); });

  nodeLayer.addEventListener("contextmenu", (e) => {
    const card = e.target.closest(".table-card");
    if (!card || !latestSchema || latestSchema.error) return;
    e.preventDefault();
    const tableId = card.dataset.table;

    ctxMenu.innerHTML = `
      <button class="p2-ctx-item" data-act="perms">🛡️ Analyze Effective Permissions</button>
      <button class="p2-ctx-item" data-act="copy">📋 Copy Table Identifier (${esc(tableId)})</button>
      <button class="p2-ctx-item" data-act="crud">⚡ Open CRUD & Models</button>
    `;

    ctxMenu.querySelector('[data-act="perms"]').addEventListener("click", () => {
      hideCtxMenu();
      openPermissionAnalyzer(tableId);
    });
    ctxMenu.querySelector('[data-act="copy"]').addEventListener("click", () => {
      hideCtxMenu();
      vscode.postMessage({ type: "copyClipboard", text: tableId, label: `Copied '${tableId}'.` });
    });
    ctxMenu.querySelector('[data-act="crud"]').addEventListener("click", () => {
      hideCtxMenu();
      const quickBtn = card.querySelector('.icon-btn[title*="CRUD"]');
      if (quickBtn) quickBtn.click();
    });

    ctxMenu.style.left = `${Math.min(e.clientX, window.innerWidth - 240)}px`;
    ctxMenu.style.top = `${Math.min(e.clientY, window.innerHeight - 130)}px`;
    ctxMenu.classList.remove("hidden");
  });

  // 5. Render Migration Trust Status Badges when opening Migration SQL
  btnOpenMigration.addEventListener("click", () => {
    const statuses = latestGitDiff?.verificationStatus || [];
    if (!statuses.length) {
      trustBar.classList.add("hidden");
      return;
    }
    trustBar.innerHTML = statuses
      .map((s) => `<span class="p2-trust-pill ${esc(s.state)}">${esc(s.label)}</span>`)
      .join("");
    trustBar.classList.remove("hidden");
  });

  document.getElementById("btnCloseCode").addEventListener("click", () => {
    trustBar.classList.add("hidden");
  });

  // 6. Listen for Extension Messages
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.type === "schemaUpdate") {
      latestSchema = msg.payload;
      if (!permModal.classList.contains("hidden") && latestSchema && !latestSchema.error) {
        requestAnalysis();
      }
    } else if (msg?.type === "gitDiffResult") {
      latestGitDiff = msg.payload?.error ? null : msg.payload;
    } else if (msg?.type === "permissionAnalysisResult") {
      renderPermissionReport(msg.payload);
    }
  });

  function renderPermissionReport(rep) {
    if (!rep || rep.error) {
      p2ResultArea.innerHTML = `<div class="issue-item error">${esc(rep?.error || "Analysis failed.")}</div>`;
      return;
    }

    const parts = [
      `<div class="p2-verdict ${esc(rep.verdictLevel)}">
        <span>${esc(rep.tableId)} · ${esc(rep.role)} · ${esc(rep.operation)}</span>
        <span>${esc(rep.verdict)}</span>
      </div>`
    ];

    (rep.steps || []).forEach((st) => {
      const icon = st.status === "pass" ? "✅" : st.status === "fail" ? "❌" : st.status === "warn" ? "⚠️" : "ℹ️";
      parts.push(`
        <div class="p2-step ${esc(st.status)}">
          <div class="p2-step-title">${icon} ${esc(st.stage)}</div>
          <div>${esc(st.detail)}</div>
        </div>
      `);
    });

    (rep.recommendations || []).forEach((rec, idx) => {
      parts.push(`
        <div class="p2-rec-box">
          <div><strong>Recommendation:</strong> ${esc(rec.text)}</div>
          ${rec.fixSql ? `<pre>${esc(rec.fixSql)}</pre>` : ""}
          ${
            rec.fixSql
              ? `<div class="issue-actions">
                   <button type="button" data-copy-rec="${idx}">Copy Fix SQL</button>
                   <button type="button" class="primary" data-apply-rec="${idx}">Apply to .kes</button>
                 </div>`
              : ""
          }
        </div>
      `);
    });

    p2ResultArea.innerHTML = parts.join("");

    p2ResultArea.querySelectorAll("[data-copy-rec]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rec = rep.recommendations[Number(btn.dataset.copyRec)];
        vscode.postMessage({ type: "copyClipboard", text: rec.fixSql, label: "Remediation SQL copied." });
      });
    });

    p2ResultArea.querySelectorAll("[data-apply-rec]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rec = rep.recommendations[Number(btn.dataset.applyRec)];
        vscode.postMessage({
          type: "appendSnippet",
          snippet: rec.fixSql,
          toast: "Security fix applied to source file."
        });
      });
    });
  }
})();