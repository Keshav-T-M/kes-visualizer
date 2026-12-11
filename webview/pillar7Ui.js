(function () {
  const toolbarRight = document.querySelector(".toolbar-right");
  const btnGitDiff = document.getElementById("btnGitDiff");
  const viewport = document.getElementById("viewport");

  let latestSchema = null;
  let latestGitMigSql = "";
  let latestEnvMd = "";

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 1. Toolbar Button
  const btnP7 = document.createElement("button");
  btnP7.id = "btnP7Hub";
  btnP7.type = "button";
  btnP7.textContent = "🧪 Sandbox & Envs";
  btnP7.title = "Verify Migrations in Sandbox & Compare Dev / Staging / Prod Snapshots";
  toolbarRight.insertBefore(btnP7, btnGitDiff);

  // 2. Modal
  const p7Modal = document.createElement("div");
  p7Modal.id = "p7Modal";
  p7Modal.className = "modal hidden";
  p7Modal.innerHTML = `
    <div class="modal-card modal-wide">
      <div class="panel-header">
        <strong>🧪 Migration Sandbox & Multi-Environment Comparison</strong>
        <button id="btnCloseP7" type="button">✕</button>
      </div>
      <div class="tabs">
        <button class="tab-btn active" data-p7tab="sandbox">Migration Sandbox</button>
        <button class="tab-btn" data-p7tab="envs">Dev / Staging / Prod Compare</button>
      </div>

      <!-- Tab 1: Migration Sandbox & Verification -->
      <div id="p7-tab-sandbox" class="tab-pane">
        <div class="form-row">
          <label>Verification Mode:</label>
          <select id="p7SandboxMode">
            <option value="static">Static Simulation (Zero Setup)</option>
            <option value="psql">Live Local PostgreSQL (Isolated Temp Schema via psql)</option>
          </select>
          <button id="btnP7LoadGitMig" type="button" title="Paste auto-generated migration from Git Diff">Load from Git Diff</button>
        </div>
        <div id="p7PsqlRow" class="form-row hidden">
          <label>Local Postgres URL:</label>
          <input id="p7PsqlUrl" placeholder="postgres://postgres:postgres@localhost:5432/postgres" style="flex:1" />
        </div>
        <textarea id="p7MigInput" rows="5" placeholder="Paste proposed migration SQL (CREATE TABLE, ALTER TABLE, CREATE INDEX, CREATE POLICY)..."></textarea>
        <div class="form-row">
          <button id="btnP7RunVerify" type="button" class="primary">Verify Migration</button>
          <span class="hint">Non-local database hosts are automatically blocked. Live runs execute inside a temporary schema and ROLLBACK.</span>
        </div>
        <div id="p7VerifyOut" class="p3-list"></div>
      </div>

      <!-- Tab 2: Multi-Environment Snapshot Comparison -->
      <div id="p7-tab-envs" class="tab-pane hidden">
        <div class="p3-check-grid">
          <div class="p3-check-card">
            <strong>Development</strong>
            <div id="p7SlotDev" class="hint" style="margin:4px 0">Not loaded</div>
            <div class="issue-actions">
              <button type="button" data-env-cur="dev">Use Current</button>
              <button type="button" data-env-pick="dev">Pick File...</button>
            </div>
          </div>
          <div class="p3-check-card">
            <strong>Staging</strong>
            <div id="p7SlotStaging" class="hint" style="margin:4px 0">Not loaded</div>
            <div class="issue-actions">
              <button type="button" data-env-cur="staging">Use Current</button>
              <button type="button" data-env-pick="staging">Pick File...</button>
            </div>
          </div>
          <div class="p3-check-card">
            <strong>Production</strong>
            <div id="p7SlotProd" class="hint" style="margin:4px 0">Not loaded</div>
            <div class="issue-actions">
              <button type="button" data-env-cur="prod">Use Current</button>
              <button type="button" data-env-pick="prod">Pick File...</button>
            </div>
          </div>
        </div>

        <div class="form-row">
          <label>Compare:</label>
          <select id="p7EnvSrc">
            <option value="dev">Development</option>
            <option value="staging">Staging</option>
            <option value="prod">Production</option>
          </select>
          <span>→</span>
          <select id="p7EnvDst">
            <option value="staging">Staging</option>
            <option value="prod" selected>Production</option>
            <option value="dev">Development</option>
          </select>
          <button id="btnP7CompareEnvs" type="button" class="primary">Compare Environments</button>
        </div>

        <div id="p7EnvOut" class="p3-list">
          <div class="hint">Load two environment snapshots above to compare tables, columns, FKs, indexes, triggers, RLS policies, grants, and enums.</div>
        </div>
        <div class="modal-actions">
          <button id="btnP7SaveEnvMd" type="button">Save Report (.md)</button>
          <button id="btnP7CopyEnvMd" type="button" class="primary">Copy Reconciliation Report</button>
        </div>
      </div>
    </div>
  `;
  viewport.appendChild(p7Modal);

  p7Modal.querySelectorAll("[data-p7tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.p7tab;
      p7Modal.querySelectorAll("[data-p7tab]").forEach((b) => b.classList.toggle("active", b.dataset.p7tab === target));
      p7Modal.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("hidden", p.id !== `p7-tab-${target}`));
    });
  });

  document.getElementById("btnCloseP7").addEventListener("click", () => p7Modal.classList.add("hidden"));
  btnP7.addEventListener("click", () => {
    if (!latestSchema || latestSchema.error) return;
    p7Modal.classList.remove("hidden");
  });

  const sandboxMode = document.getElementById("p7SandboxMode");
  sandboxMode.addEventListener("change", () => {
    document.getElementById("p7PsqlRow").classList.toggle("hidden", sandboxMode.value !== "psql");
  });

  document.getElementById("btnP7LoadGitMig").addEventListener("click", () => {
    if (latestGitMigSql) {
      document.getElementById("p7MigInput").value = latestGitMigSql;
    } else {
      vscode.postMessage({ type: "requestGitDiff" });
    }
  });

  document.getElementById("btnP7RunVerify").addEventListener("click", () => {
    vscode.postMessage({
      type: "verifyMigrationSandbox",
      migrationSql: document.getElementById("p7MigInput").value,
      mode: sandboxMode.value,
      connectionUrl: document.getElementById("p7PsqlUrl").value.trim()
    });
  });

  p7Modal.querySelectorAll("[data-env-cur]").forEach((btn) => {
    btn.addEventListener("click", () => {
      vscode.postMessage({ type: "assignEnvSnapshot", slot: btn.dataset.envCur, useCurrent: true });
    });
  });

  p7Modal.querySelectorAll("[data-env-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      vscode.postMessage({ type: "assignEnvSnapshot", slot: btn.dataset.envPick, useCurrent: false });
    });
  });

  document.getElementById("btnP7CompareEnvs").addEventListener("click", () => {
    vscode.postMessage({
      type: "compareEnvironments",
      sourceSlot: document.getElementById("p7EnvSrc").value,
      targetSlot: document.getElementById("p7EnvDst").value
    });
  });

  document.getElementById("btnP7CopyEnvMd").addEventListener("click", () => {
    if (!latestEnvMd) return;
    vscode.postMessage({ type: "copyClipboard", text: latestEnvMd, label: "Reconciliation report copied." });
  });

  document.getElementById("btnP7SaveEnvMd").addEventListener("click", () => {
    if (!latestEnvMd) return;
    vscode.postMessage({ type: "exportFile", format: "md", content: latestEnvMd });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.type === "schemaUpdate") {
      latestSchema = msg.payload;
    } else if (msg?.type === "gitDiffResult" && msg.payload && !msg.payload.error) {
      latestGitMigSql = msg.payload.migrationSql || "";
    } else if (msg?.type === "sandboxVerifyResult") {
      renderSandboxReport(msg.payload);
    } else if (msg?.type === "envSnapshotsState") {
      const st = msg.payload || {};
      const fmt = (s) => (s ? `${s.file} (${s.tableCount} tables)` : "Not loaded");
      document.getElementById("p7SlotDev").textContent = fmt(st.dev);
      document.getElementById("p7SlotStaging").textContent = fmt(st.staging);
      document.getElementById("p7SlotProd").textContent = fmt(st.prod);
    } else if (msg?.type === "envCompareResult") {
      renderEnvCompare(msg.payload);
    }
  });

  function renderSandboxReport(rep) {
    const out = document.getElementById("p7VerifyOut");
    if (!rep || rep.error) {
      out.innerHTML = `<div class="issue-item error">${esc(rep?.error || "Verification failed.")}</div>`;
      return;
    }

    const pills = (rep.verificationStatus || [])
      .map((s) => `<span class="p2-trust-pill ${esc(s.state)}">${esc(s.label)}</span>`)
      .join("");

    const checksHtml = (rep.checks || [])
      .map((c) => {
        const icon = c.status === "pass" ? "✅" : c.status === "fail" ? "❌" : "⚠️";
        return `<div class="p2-step ${esc(c.status)}"><div class="p2-step-title">${icon} ${esc(c.name)}</div><div>${esc(c.detail)}</div></div>`;
      })
      .join("");

    const risksHtml = (rep.risks || [])
      .map((r) => `<div class="issue-item warn">⚠️ ${esc(r)}</div>`)
      .join("");

    out.innerHTML = `
      <div class="p2-verdict ${rep.passed ? "ok" : "danger"}">
        <span>Sandbox Verification (${rep.statementCount} statement(s))</span>
        <span>${rep.passed ? "VERIFIED" : "FAILED"}</span>
      </div>
      <div class="p2-trust-bar" style="border-radius:6px">${pills}</div>
      ${checksHtml}
      ${risksHtml}
      <div class="field-lbl">Draft Rollback SQL (${rep.rollbackFeasible ? "Structurally Reversible" : "Contains Irreversible Ops"}):</div>
      <pre class="compact-pre">${esc(rep.rollbackSql)}</pre>
    `;
  }

  function renderEnvCompare(rep) {
    const out = document.getElementById("p7EnvOut");
    if (!rep || rep.error) {
      out.innerHTML = `<div class="issue-item error">${esc(rep?.error || "Comparison failed.")}</div>`;
      return;
    }
    latestEnvMd = rep.reconciliationMarkdown || "";

    const parts = [
      `<div class="p2-verdict ${rep.isDrifted ? "danger" : "ok"}">
        <span>${esc(rep.sourceName)} (${esc(rep.sourceFile)}) → ${esc(rep.targetName)} (${esc(rep.targetFile)})</span>
        <span>${rep.isDrifted ? `${rep.totalDiffs} DRIFT ITEM(S)` : "IN SYNC"}</span>
      </div>`
    ];

    const pushItems = (cls, list) => {
      list.forEach((txt) => parts.push(`<div class="issue-item ${cls}">${esc(txt)}</div>`));
    };

    pushItems("error", rep.tables.missingInTarget.map((t) => `Missing table in ${rep.targetName}: ${t}`));
    pushItems("warn", rep.tables.extraInTarget.map((t) => `Extra table only in ${rep.targetName}: ${t}`));
    pushItems("warn", rep.columns.map((c) => `Column ${c.table}.${c.column}: ${c.detail}`));
    pushItems("warn", rep.foreignKeys.map((f) => f.detail));
    pushItems("warn", rep.indexes.map((i) => i.detail));
    pushItems("warn", rep.triggers.map((t) => t.detail));
    pushItems("error", rep.rls.map((r) => `RLS mismatch on ${r.table}: ${rep.sourceName}=${r.sourceRls ? "ON" : "OFF"} vs ${rep.targetName}=${r.targetRls ? "ON" : "OFF"}`));
    pushItems("warn", rep.policies.map((p) => p.detail));
    pushItems("warn", rep.privileges.map((p) => p.detail));
    pushItems("warn", rep.enums.map((e) => e.detail));

    if (!rep.isDrifted) {
      parts.push(`<div class="issue-item ok">No table, column, FK, index, trigger, RLS, policy, grant, or enum differences found.</div>`);
    }

    out.innerHTML = parts.join("");
  }
})();