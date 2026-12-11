(function () {
  const toolbarRight = document.querySelector(".toolbar-right");
  const btnOrphans = document.getElementById("btnOrphans");
  const viewport = document.getElementById("viewport");
  const nodeLayer = document.getElementById("nodeLayer");
  const edgeLayer = document.getElementById("edgeLayer");
  const labelLayer = document.getElementById("labelLayer");

  let latestSchema = null;
  let showInferred = false;
  let isPatchingSvg = false;
  let isDecoratingCards = false;

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 1. Toolbar Controls: Infer Links, Behavior Graph, Partitions
  const btnInfer = document.createElement("button");
  btnInfer.id = "btnP4Infer";
  btnInfer.type = "button";
  btnInfer.className = "toggle-btn p4-inferred-btn";
  btnInfer.textContent = "🔗 Infer (0)";
  btnInfer.title = "Toggle dashed purple inferred legacy relationships (never treated as real constraints)";

  const btnInferList = document.createElement("button");
  btnInferList.id = "btnP4InferList";
  btnInferList.type = "button";
  btnInferList.className = "hidden";
  btnInferList.textContent = "Promote FKs";
  btnInferList.title = "Review inferred legacy FKs and generate ALTER TABLE ADD CONSTRAINT SQL";

  const btnBehavior = document.createElement("button");
  btnBehavior.id = "btnP4Behavior";
  btnBehavior.type = "button";
  btnBehavior.textContent = "⚙️ Behavior";
  btnBehavior.title = "Trigger & Function Dependency Behavior Graph";

  const btnPartitions = document.createElement("button");
  btnPartitions.id = "btnP4Partitions";
  btnPartitions.type = "button";
  btnPartitions.textContent = "📂 Partitions";
  btnPartitions.title = "PostgreSQL Partition & Table Inheritance Explorer";

  btnOrphans.insertAdjacentElement("afterend", btnPartitions);
  btnOrphans.insertAdjacentElement("afterend", btnBehavior);
  btnOrphans.insertAdjacentElement("afterend", btnInferList);
  btnOrphans.insertAdjacentElement("afterend", btnInfer);

  // 2. Shared Pillar 4 Modal
  const p4Modal = document.createElement("div");
  p4Modal.id = "p4Modal";
  p4Modal.className = "modal hidden";
  p4Modal.innerHTML = `
    <div class="modal-card modal-wide">
      <div class="panel-header">
        <strong id="p4ModalTitle">Behavioral Analysis</strong>
        <button id="btnCloseP4" type="button">✕</button>
      </div>
      <div id="p4ModalBody" class="modal-body"></div>
      <div id="p4ModalFooter" class="modal-actions hidden"></div>
    </div>
  `;
  viewport.appendChild(p4Modal);

  const p4Title = document.getElementById("p4ModalTitle");
  const p4Body = document.getElementById("p4ModalBody");
  const p4Footer = document.getElementById("p4ModalFooter");

  document.getElementById("btnCloseP4").addEventListener("click", () => {
    p4Modal.classList.add("hidden");
  });

  function openModal(title, bodyHtml, footerHtml = "") {
    p4Title.textContent = title;
    p4Body.innerHTML = bodyHtml;
    p4Footer.innerHTML = footerHtml;
    p4Footer.classList.toggle("hidden", !footerHtml);
    p4Modal.classList.remove("hidden");
  }

  // --- Feature 15: Legacy Inferred Relationships ---
  btnInfer.addEventListener("click", () => {
    if (!latestSchema || latestSchema.error) return;
    showInferred = !showInferred;
    btnInfer.classList.toggle("active", showInferred);
    btnInferList.classList.toggle("hidden", !showInferred || !(latestSchema.inferredRelations || []).length);
    patchSvgEdgesAndLabels();
  });

  function openInferredModal() {
    const list = latestSchema?.inferredRelations || [];
    if (!list.length) {
      openModal("Legacy Relationship Inference", `<div class="hint">No implicit/inferred relationships detected — all likely FK columns already have explicit constraints.</div>`);
      return;
    }

    const cardsHtml = list
      .map(
        (rel, idx) => `
      <div class="p4-infer-card">
        <div class="p4-infer-head">
          <span>${esc(rel.fromId)}.${esc(rel.fromCol)} → ${esc(rel.toId)}.${esc(rel.toCol)} (${esc(rel.cardinality)})</span>
          <span class="p4-conf ${esc(rel.confidence)}">INFERRED · ${esc(rel.confidence)}</span>
        </div>
        <div class="hint">${esc(rel.reason)} — Not an active DB constraint.</div>
        <pre>${esc(rel.alterSql)}</pre>
        <div class="issue-actions">
          <button type="button" class="primary" data-copy-inf="${idx}">Generate / Copy ALTER TABLE</button>
        </div>
      </div>`
      )
      .join("");

    const allSql = list.map((r) => r.alterSql).join("\n\n");
    openModal(
      `Legacy Relationship Inference (${list.length} Suggested Links — Never Auto-Applied)`,
      `<div class="hint">These virtual links are inferred from naming conventions, data types, and indexes. Review before applying to your database.</div>${cardsHtml}`,
      `<button id="btnP4CopyAllAlter" type="button" class="primary">Copy All ALTER TABLE Statements</button>`
    );

    p4Body.querySelectorAll("[data-copy-inf]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rel = list[Number(btn.dataset.copyInf)];
        vscode.postMessage({
          type: "copyClipboard",
          text: rel.alterSql,
          label: `Copied ALTER TABLE FK for ${rel.fromId}.${rel.fromCol}.`
        });
      });
    });

    const copyAllBtn = document.getElementById("btnP4CopyAllAlter");
    if (copyAllBtn) {
      copyAllBtn.addEventListener("click", () => {
        vscode.postMessage({
          type: "copyClipboard",
          text: allSql,
          label: `Copied ${list.length} ALTER TABLE ADD CONSTRAINT statement(s).`
        });
      });
    }
  }

  btnInferList.addEventListener("click", openInferredModal);

  // --- Feature 17: Trigger & Function Behavior Graph ---
  function openBehaviorModal(preselectTableId = null) {
    const bg = latestSchema?.behaviorGraph;
    const tbls = bg?.tablesWithTriggers || [];

    if (!tbls.length) {
      openModal(
        "⚙️ Trigger & Function Behavior Graph",
        `<div class="hint">No triggers found in this schema. Add PostgreSQL <code>CREATE TRIGGER</code> and <code>CREATE FUNCTION</code> definitions to map downstream write dependencies.</div>`
      );
      return;
    }

    const activeTbl = preselectTableId && bg.tableGraphs[preselectTableId] ? preselectTableId : tbls[0];
    const optionsHtml = tbls
      .map((id) => `<option value="${esc(id)}" ${id === activeTbl ? "selected" : ""}>${esc(id)} (${bg.tableGraphs[id].triggerCount} trigger)</option>`)
      .join("");

    const recWarnHtml = (bg.recursiveWarnings || [])
      .map((w) => `<div class="issue-item error">⚠️ ${esc(w)}</div>`)
      .join("");

    openModal(
      "⚙️ Trigger & Function Behavior Graph",
      `
      <div class="form-row">
        <label>Triggering Table:</label>
        <select id="p4BehTableSel">${optionsHtml}</select>
        <button id="btnP4HighlightIndirect" type="button">Highlight Indirect Writes on Canvas</button>
        <button id="btnP4ClearIndirect" type="button">Clear Highlight</button>
      </div>
      ${recWarnHtml}
      <div id="p4BehSummary" class="hint"></div>
      <div id="p4BehTree" class="p4-behavior-tree"></div>
      `,
      `<button id="btnP4CopyChain" type="button" class="primary">Copy Execution Chain</button>`
    );

    const sel = document.getElementById("p4BehTableSel");
    const treeEl = document.getElementById("p4BehTree");
    const sumEl = document.getElementById("p4BehSummary");

    const renderSelected = () => {
      const g = bg.tableGraphs[sel.value];
      if (!g) return;
      treeEl.textContent = g.chainText;
      sumEl.textContent = g.indirectWrites.length
        ? `Indirect downstream tables modified by triggers/functions: ${g.indirectWrites.join(", ")}`
        : "No downstream table write statements detected inside trigger function body.";
    };

    sel.addEventListener("change", renderSelected);
    renderSelected();

    document.getElementById("btnP4HighlightIndirect").addEventListener("click", () => {
      const g = bg.tableGraphs[sel.value];
      document.querySelectorAll(".table-card").forEach((c) => {
        c.classList.toggle("p4-indirect-write", Boolean(g?.indirectWrites.includes(c.dataset.table)));
      });
    });

    document.getElementById("btnP4ClearIndirect").addEventListener("click", () => {
      document.querySelectorAll(".table-card").forEach((c) => c.classList.remove("p4-indirect-write"));
    });

    document.getElementById("btnP4CopyChain").addEventListener("click", () => {
      const g = bg.tableGraphs[sel.value];
      if (g) {
        vscode.postMessage({
          type: "copyClipboard",
          text: g.chainText,
          label: `Copied Behavior Graph execution chain for '${g.tableId}'.`
        });
      }
    });
  }

  btnBehavior.addEventListener("click", () => openBehaviorModal(null));

  // --- Feature 18: Partition & Inheritance Explorer ---
  function openPartitionsModal() {
    const p = latestSchema?.partitions;
    const groups = p?.groups || [];
    const inh = p?.inheritanceTrees || [];

    if (!groups.length && !inh.length) {
      openModal(
        "📂 Partition & Table Inheritance Explorer",
        `<div class="hint">No PostgreSQL partitioned tables (<code>PARTITION BY RANGE|LIST|HASH</code>) or inherited tables (<code>INHERITS</code>) found in this schema.</div>`
      );
      return;
    }

    const parts = [];
    groups.forEach((g) => {
      const childRows = g.children.length
        ? g.children
            .map((ch) => {
              const idxStr = ch.indexes.length
                ? ` · Local indexes: ${ch.indexes.map((i) => `${i.name}(${i.columns.join(",")})`).join(", ")}`
                : "";
              return `<div class="p4-part-row">
                <span>${ch.isDefault ? "🛡️ " : "📄 "}<strong>${esc(ch.id)}</strong>${esc(idxStr)}</span>
                <span class="p4-part-bound">${esc(ch.bound)}</span>
              </div>`;
            })
            .join("")
        : `<div class="issue-item warn">No child partitions attached yet.</div>`;

      const warnHtml = g.warnings
        .map((w) => `<div class="issue-item warn">⚠️ ${esc(w)}</div>`)
        .join("");

      parts.push(`
        <div class="p4-part-card">
          <div class="p4-infer-head">
            <span>📂 ${esc(g.parentId)}</span>
            <span class="badge">PARTITION BY ${esc(g.strategy)} (${esc(g.keys.join(", "))})</span>
          </div>
          <div class="hint">Child Partitions: ${g.children.length} · Default Partition: ${g.hasDefaultPartition ? "✅ Present" : "⚠️ Missing"}</div>
          ${warnHtml}
          ${childRows}
        </div>
      `);
    });

    if (inh.length) {
      parts.push(`
        <div class="p4-part-card">
          <div class="p4-infer-head"><span>🧬 Classic Table Inheritance (INHERITS)</span></div>
          ${inh.map((x) => `<div class="p4-part-row"><span><strong>${esc(x.childId)}</strong> INHERITS <strong>${esc(x.parentId)}</strong></span></div>`).join("")}
        </div>
      `);
    }

    openModal("📂 Partition & Table Inheritance Explorer", parts.join(""));
  }

  btnPartitions.addEventListener("click", openPartitionsModal);

  // --- Canvas Decoration: DEF / CHK / COMMENT Badges + Inline Expandable Partitions ---
  function decorateCards() {
    if (isDecoratingCards || !latestSchema || latestSchema.error) return;
    isDecoratingCards = true;
    try {
      const tblById = new Map((latestSchema.tables || []).map((t) => [t.id, t]));
      const partGroups = new Map((latestSchema.partitions?.groups || []).map((g) => [g.parentId, g]));
      const bg = latestSchema.behaviorGraph?.tableGraphs || {};

      nodeLayer.querySelectorAll(".table-card").forEach((card) => {
        if (card.dataset.p4Decorated === "1") return;
        const tid = card.dataset.table;
        const tbl = tblById.get(tid);
        if (!tbl) return;
        card.dataset.p4Decorated = "1";

        const titleWrap = card.querySelector(".header-title");
        const actionsWrap = card.querySelector(".header-actions");

        if (titleWrap) {
          if (tbl.comment) {
            const c = document.createElement("span");
            c.className = "p4-badge cmt";
            c.textContent = "💬";
            c.title = `Table Comment: ${tbl.comment}`;
            titleWrap.appendChild(c);
          }
          if (tbl.checks && tbl.checks.length) {
            const ck = document.createElement("span");
            ck.className = "p4-badge chk";
            ck.textContent = "CHK";
            ck.title = `Table CHECK: ${tbl.checks.join(" | ")}`;
            titleWrap.appendChild(ck);
          }
          if (tbl.inherits && tbl.inherits.length) {
            const inh = document.createElement("span");
            inh.className = "p4-badge inh";
            inh.textContent = "INHERITS";
            inh.title = `Inherits from: ${tbl.inherits.join(", ")}`;
            titleWrap.appendChild(inh);
          }
        }

        if (actionsWrap && bg[tid]) {
          const bBtn = document.createElement("button");
          bBtn.type = "button";
          bBtn.className = "icon-btn";
          bBtn.textContent = "⚙️";
          bBtn.title = `Open Behavior Graph (${bg[tid].triggerCount} trigger(s))`;
          bBtn.addEventListener("mousedown", (e) => e.stopPropagation());
          bBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openBehaviorModal(tid);
          });
          actionsWrap.insertBefore(bBtn, actionsWrap.firstChild);
        }

        // Column DEFAULT / CHECK / COMMENT badges
        const colByName = new Map(tbl.columns.map((c) => [c.name, c]));
        card.querySelectorAll(".col-row").forEach((row) => {
          const full = row.dataset.col || "";
          const cName = full.slice(tid.length + 1);
          const col = colByName.get(cName);
          if (!col) return;
          const nameBox = row.querySelector(".col-name");
          if (!nameBox) return;

          if (col.defaultVal) {
            const b = document.createElement("span");
            b.className = "p4-badge def";
            b.textContent = "DEF";
            b.title = `DEFAULT ${col.defaultVal}`;
            nameBox.appendChild(b);
          }
          if (col.checkExpr) {
            const b = document.createElement("span");
            b.className = "p4-badge chk";
            b.textContent = "CHK";
            b.title = `CHECK (${col.checkExpr})`;
            nameBox.appendChild(b);
          }
          if (col.comment) {
            const b = document.createElement("span");
            b.className = "p4-badge cmt";
            b.textContent = "💬";
            b.title = col.comment;
            nameBox.appendChild(b);
          }
        });

        // Inline expandable Partition tree on parent table card
        const pGroup = partGroups.get(tid);
        if (pGroup) {
          const footer = document.createElement("div");
          footer.className = "p4-part-footer";
          footer.addEventListener("mousedown", (e) => e.stopPropagation());

          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.className = "p4-part-toggle";
          toggle.innerHTML = `<span>📂 ${esc(pGroup.strategy)} (${esc(pGroup.keys.join(", "))}) · ${pGroup.children.length} part(s)</span><span>▸</span>`;

          const listBox = document.createElement("div");
          listBox.className = "p4-part-children hidden";
          listBox.innerHTML = pGroup.children.length
            ? pGroup.children
                .map(
                  (ch) => `<div class="p4-part-row">
                    <span>${ch.isDefault ? "🛡️ " : ""}${esc(ch.name)}</span>
                    <span class="p4-part-bound">${esc(ch.bound.slice(0, 28))}</span>
                  </div>`
                )
                .join("")
            : `<div class="p4-part-bound">⚠️ 0 partitions defined</div>`;

          toggle.addEventListener("click", (e) => {
            e.stopPropagation();
            const isHidden = listBox.classList.toggle("hidden");
            toggle.lastElementChild.textContent = isHidden ? "▸" : "▾";
          });

          footer.appendChild(toggle);
          footer.appendChild(listBox);
          card.appendChild(footer);
        }
      });
    } finally {
      isDecoratingCards = false;
    }
  }

  // --- SVG Patching: Clean Self-Referential Corner Loops + Dashed Purple Inferred Links ---
  function getCardEl(tableId) {
    return nodeLayer.querySelector(`.table-card[data-table="${CSS.escape(tableId)}"]`);
  }

  function computeInferredGeometry(rel) {
    const fromCard = getCardEl(rel.fromId);
    const toCard = getCardEl(rel.toId);
    if (!fromCard || !toCard) return null;

    const fromRow = fromCard.querySelector(`.col-row[data-col="${CSS.escape(rel.fromId + "." + rel.fromCol)}"]`);
    const toRow = toCard.querySelector(`.col-row[data-col="${CSS.escape(rel.toId + "." + rel.toCol)}"]`);
    if (!fromRow || !toRow) return null;

    const fLeft = fromCard.offsetLeft;
    const fRight = fLeft + fromCard.offsetWidth;
    const fY = fromCard.offsetTop + fromRow.offsetTop + fromRow.offsetHeight / 2;

    if (rel.fromId === rel.toId) {
      const tY = fromCard.offsetTop + toRow.offsetTop + toRow.offsetHeight / 2;
      const topY = fromCard.offsetTop - 26;
      const outX = fRight + 58;
      const topMidX = fRight - 28;
      return {
        isSelf: true,
        d: `M ${fRight} ${fY} C ${outX} ${fY}, ${outX} ${topY}, ${topMidX} ${topY} C ${fRight + 24} ${topY}, ${outX - 10} ${tY}, ${fRight} ${tY}`,
        pillX: outX + 8,
        pillY: (fY + tY) / 2
      };
    }

    const tLeft = toCard.offsetLeft;
    const tRight = tLeft + toCard.offsetWidth;
    const tY = toCard.offsetTop + toRow.offsetTop + toRow.offsetHeight / 2;

    let x1, x2, cx1, cx2;
    if (fRight + 30 < tLeft) {
      x1 = fRight; x2 = tLeft;
      const b = Math.max(60, (x2 - x1) * 0.45);
      cx1 = x1 + b; cx2 = x2 - b;
    } else if (tRight + 30 < fLeft) {
      x1 = fLeft; x2 = tRight;
      const b = Math.max(60, (x1 - x2) * 0.45);
      cx1 = x1 - b; cx2 = x2 + b;
    } else {
      x1 = fRight; x2 = tRight;
      const loop = Math.max(fRight, tRight) + 95;
      cx1 = loop; cx2 = loop;
    }

    return {
      isSelf: false,
      d: `M ${x1} ${fY} C ${cx1} ${fY}, ${cx2} ${tY}, ${x2} ${tY}`,
      pillX: 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2,
      pillY: 0.125 * fY + 0.375 * fY + 0.375 * tY + 0.125 * tY
    };
  }

  function patchSvgEdgesAndLabels() {
    if (isPatchingSvg || !latestSchema || latestSchema.error) return;
    isPatchingSvg = true;
    const svgNS = "http://www.w3.org/2000/svg";

    try {
      // Remove previously injected inferred SVG items before re-drawing
      edgeLayer.querySelectorAll(".p4-inferred-el").forEach((el) => el.remove());
      labelLayer.querySelectorAll(".p4-inferred-el").forEach((el) => el.remove());

      // Ensure purple marker exists inside edgeLayer <defs>
      let defs = edgeLayer.querySelector("defs");
      if (defs && !defs.querySelector("#p4-arrow-purple")) {
        const marker = document.createElementNS(svgNS, "marker");
        marker.setAttribute("id", "p4-arrow-purple");
        marker.setAttribute("markerWidth", "10");
        marker.setAttribute("markerHeight", "7");
        marker.setAttribute("refX", "9");
        marker.setAttribute("refY", "3.5");
        marker.setAttribute("orient", "auto");
        const poly = document.createElementNS(svgNS, "polygon");
        poly.setAttribute("points", "0 0, 10 3.5, 0 7");
        poly.setAttribute("fill", "#c084fc");
        marker.appendChild(poly);
        defs.appendChild(marker);
      }

      // 1. Upgrade self-referential FK paths into clean corner loop arcs
      const validRels = (latestSchema.relations || []).filter((r) => !r.broken);
      const basePaths = Array.from(edgeLayer.querySelectorAll(":scope > path:not(.p4-inferred-el)"));
      const baseLabels = Array.from(labelLayer.querySelectorAll(":scope > g:not(.p4-inferred-el)"));

      validRels.forEach((rel, idx) => {
        if (!rel.isSelfRef) return;
        const card = getCardEl(rel.fromId);
        if (!card) return;
        const fromRow = card.querySelector(`.col-row[data-col="${CSS.escape(rel.fromId + "." + rel.fromCol)}"]`);
        const toRow = card.querySelector(`.col-row[data-col="${CSS.escape(rel.toId + "." + rel.toCol)}"]`);
        if (!fromRow || !toRow) return;

        const rightX = card.offsetLeft + card.offsetWidth;
        const fY = card.offsetTop + fromRow.offsetTop + fromRow.offsetHeight / 2;
        const tY = card.offsetTop + toRow.offsetTop + toRow.offsetHeight / 2;
        const arcX = rightX + 68;
        const loopTop = Math.min(fY, tY) - 24;
        const loopBot = Math.max(fY, tY) + 24;

        if (basePaths[idx]) {
          basePaths[idx].setAttribute(
            "d",
            `M ${rightX} ${fY} C ${arcX} ${fY + 12}, ${arcX} ${loopBot}, ${arcX - 8} ${(fY + tY) / 2} C ${arcX} ${loopTop}, ${arcX} ${tY - 12}, ${rightX} ${tY}`
          );
        }

        if (baseLabels[idx]) {
          const rect = baseLabels[idx].querySelector("rect");
          const txt = baseLabels[idx].querySelector("text");
          if (rect && txt) {
            const w = Number(rect.getAttribute("width")) || 44;
            const px = arcX + 6;
            const py = (fY + tY) / 2;
            rect.setAttribute("x", String(px - w / 2));
            rect.setAttribute("y", String(py - 9));
            txt.setAttribute("x", String(px));
            txt.setAttribute("y", String(py + 3.4));
            if (!txt.textContent.startsWith("SELF")) {
              txt.textContent = `SELF · ${txt.textContent}`;
              const nw = txt.textContent.length * 5.8 + 14;
              rect.setAttribute("width", String(nw));
              rect.setAttribute("x", String(px - nw / 2));
            }
          }
        }
      });

      // 2. Render dashed purple Inferred Virtual Relationships when toggled ON
      if (showInferred) {
        (latestSchema.inferredRelations || []).forEach((rel) => {
          const g = computeInferredGeometry(rel);
          if (!g) return;

          const path = document.createElementNS(svgNS, "path");
          path.setAttribute("class", "p4-inferred-el");
          path.setAttribute("d", g.d);
          path.setAttribute("stroke", "#c084fc");
          path.setAttribute("stroke-width", "2");
          path.setAttribute("stroke-dasharray", "6 4");
          path.setAttribute("fill", "none");
          path.setAttribute("marker-end", "url(#p4-arrow-purple)");
          edgeLayer.appendChild(path);

          const txtStr = `INFERRED · ${rel.cardinality}`;
          const pw = txtStr.length * 5.6 + 14;
          const wrap = document.createElementNS(svgNS, "g");
          wrap.setAttribute("class", "p4-inferred-el");
          wrap.style.pointerEvents = "auto";
          wrap.style.cursor = "pointer";

          const titleEl = document.createElementNS(svgNS, "title");
          titleEl.textContent = `${rel.reason} (Click to generate ALTER TABLE SQL)`;
          wrap.appendChild(titleEl);

          const bg = document.createElementNS(svgNS, "rect");
          bg.setAttribute("x", String(g.pillX - pw / 2));
          bg.setAttribute("y", String(g.pillY - 9));
          bg.setAttribute("width", String(pw));
          bg.setAttribute("height", "18");
          bg.setAttribute("rx", "9");
          bg.setAttribute("fill", "#2e1065");
          bg.setAttribute("stroke", "#c084fc");
          bg.setAttribute("stroke-width", "1.2");
          bg.setAttribute("stroke-dasharray", "3 2");
          wrap.appendChild(bg);

          const textEl = document.createElementNS(svgNS, "text");
          textEl.setAttribute("x", String(g.pillX));
          textEl.setAttribute("y", String(g.pillY + 3.4));
          textEl.setAttribute("fill", "#f3e8ff");
          textEl.setAttribute("font-size", "8.8");
          textEl.setAttribute("font-weight", "700");
          textEl.setAttribute("text-anchor", "middle");
          textEl.textContent = txtStr;
          wrap.appendChild(textEl);

          wrap.addEventListener("click", (e) => {
            e.stopPropagation();
            openInferredModal();
          });

          labelLayer.appendChild(wrap);
        });
      }
    } finally {
      isPatchingSvg = false;
    }
  }

  // Observe card & edge renders from app.js automatically (zero changes to app.js!)
  new MutationObserver(() => decorateCards()).observe(nodeLayer, { childList: true });
  new MutationObserver(() => patchSvgEdgesAndLabels()).observe(edgeLayer, { childList: true });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.type === "schemaUpdate") {
      latestSchema = msg.payload;
      const infCount = latestSchema?.inferredRelations?.length || 0;
      const trigTables = latestSchema?.behaviorGraph?.tablesWithTriggers?.length || 0;
      const partCount =
        (latestSchema?.partitions?.groups?.length || 0) +
        (latestSchema?.partitions?.inheritanceTrees?.length || 0);

      btnInfer.textContent = `🔗 Infer (${infCount})`;
      btnInferList.classList.toggle("hidden", !showInferred || infCount === 0);
      btnBehavior.textContent = trigTables ? `⚙️ Behavior (${trigTables})` : "⚙️ Behavior";
      btnPartitions.textContent = partCount ? `📂 Partitions (${partCount})` : "📂 Partitions";

      setTimeout(() => {
        decorateCards();
        patchSvgEdgesAndLabels();
      }, 0);
    }
  });
})();