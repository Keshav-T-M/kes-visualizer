(function () {
  const toolbar = document.querySelector(".toolbar");
  const toolbarRight = document.querySelector(".toolbar-right");
  const btnFocus = document.getElementById("btnFocus");
  const btnSaveLayout = document.getElementById("btnSaveLayout");
  const btnLockAll = document.getElementById("btnLockAll");
  const viewport = document.getElementById("viewport");
  const world = document.getElementById("world");
  const schemaLayer = document.getElementById("schemaLayer");
  const edgeLayer = document.getElementById("edgeLayer");
  const nodeLayer = document.getElementById("nodeLayer");
  const noteLayer = document.getElementById("noteLayer");
  const labelLayer = document.getElementById("labelLayer");

  const SCHEMA_COLORS = ["#38bdf8", "#a855f7", "#22c55e", "#f59e0b", "#ec4899", "#14b8a6"];
  const TABLE_PALETTE = ["", "#0369a1", "#6d28d9", "#15803d", "#b45309", "#be123c", "#0f766e"];
  const CULLING_THRESHOLD = 45;

  const state = {
    schema: null,
    workAreas: {},         // name -> string[] of table IDs
    activeWorkArea: "All",
    collapsedSchemas: new Set(),
    collapsedBoxes: new Map(), // schema -> { x, y, w, h }
    compactMode: "all",    // "all" | "keys" | "headers"
    routing: "curved",     // "curved" | "orthogonal"
    theme: "auto",         // "auto" | "dark" | "light"
    widths: new Map(),     // tableId -> px
    colors: new Map(),     // tableId -> hex (synced with app.js clicks)
    locked: new Set(),     // tableId (synced with app.js clicks)
    loadedLayoutOnce: false
  };

  let isUpdatingEdges = false;
  let isUpdatingSchemas = false;
  let rafCullId = null;
  let rafEdgeId = null;

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getSchemaColor(schema) {
    const list = state.schema?.schemas || [];
    return SCHEMA_COLORS[Math.max(0, list.indexOf(schema)) % SCHEMA_COLORS.length];
  }

  // --- 1. Toolbar Controls: Compact Mode, Routing Toggle, Theme Toggle ---
  const compactSelect = document.createElement("select");
  compactSelect.id = "p5CompactSelect";
  compactSelect.title = "Compact Table Mode (hide non-key columns on dense schemas)";
  compactSelect.innerHTML = `
    <option value="all">Cols: All</option>
    <option value="keys">Cols: PK/FK</option>
    <option value="headers">Cols: Headers</option>
  `;

  const btnRouting = document.createElement("button");
  btnRouting.id = "btnP5Routing";
  btnRouting.type = "button";
  btnRouting.className = "toggle-btn";
  btnRouting.textContent = "📐 Curved";
  btnRouting.title = "Switch between Curved Bezier and 90° Orthogonal Elbow routing";

  const btnTheme = document.createElement("button");
  btnTheme.id = "btnP5Theme";
  btnTheme.type = "button";
  btnTheme.textContent = "🌓 Auto";
  btnTheme.title = "Theme: Auto-sync with VS Code, Dark, or Light";

  btnFocus.insertAdjacentElement("afterend", btnTheme);
  btnFocus.insertAdjacentElement("afterend", btnRouting);
  btnFocus.insertAdjacentElement("afterend", compactSelect);

  // --- 2. Work Area Bar (below toolbar) ---
  const waBar = document.createElement("div");
  waBar.id = "p5WorkAreaBar";
  waBar.className = "p5-workarea-bar";
  waBar.innerHTML = `
    <div id="p5WaTabs" class="p5-wa-tabs"></div>
    <div id="p5PerfBadge" class="p5-perf-pill hidden"></div>
  `;
  toolbar.insertAdjacentElement("afterend", waBar);

  const waTabsEl = document.getElementById("p5WaTabs");
  const perfBadgeEl = document.getElementById("p5PerfBadge");

  // --- 3. Work Area Editor Modal ---
  const waModal = document.createElement("div");
  waModal.id = "p5WaModal";
  waModal.className = "modal hidden";
  waModal.innerHTML = `
    <div class="modal-card modal-wide">
      <div class="panel-header">
        <strong id="p5WaModalTitle">Create Work Area</strong>
        <button id="btnCloseP5Wa" type="button">✕</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <label class="field-lbl">Area Name:</label>
          <input id="p5WaNameInput" placeholder="e.g. Auth, Billing, Orders..." style="flex:1" />
          <button id="btnP5WaAll" type="button">Check All</button>
          <button id="btnP5WaNone" type="button">Uncheck All</button>
        </div>
        <div id="p5WaSchemaQuick" class="form-row"></div>
        <div id="p5WaTableGrid" class="p5-wa-grid"></div>
      </div>
      <div class="modal-actions">
        <button id="btnSaveP5Wa" type="button" class="primary">Save Work Area</button>
      </div>
    </div>
  `;
  viewport.appendChild(waModal);

  let editingAreaOldName = null;

  document.getElementById("btnCloseP5Wa").addEventListener("click", () => waModal.classList.add("hidden"));
  document.getElementById("btnP5WaAll").addEventListener("click", () => {
    waModal.querySelectorAll("#p5WaTableGrid input[type=checkbox]").forEach((cb) => (cb.checked = true));
  });
  document.getElementById("btnP5WaNone").addEventListener("click", () => {
    waModal.querySelectorAll("#p5WaTableGrid input[type=checkbox]").forEach((cb) => (cb.checked = false));
  });

  function openWorkAreaModal(existingName = null) {
    if (!state.schema || state.schema.error) return;
    editingAreaOldName = existingName;
    document.getElementById("p5WaModalTitle").textContent = existingName
      ? `Edit Work Area: ${existingName}`
      : "Create Work Area View";

    const nameInput = document.getElementById("p5WaNameInput");
    nameInput.value = existingName || "";

    const selected = new Set(existingName ? state.workAreas[existingName] || [] : []);
    const grid = document.getElementById("p5WaTableGrid");
    grid.innerHTML = state.schema.tables
      .map(
        (t) => `<label class="p5-wa-check">
          <input type="checkbox" value="${esc(t.id)}" data-schema="${esc(t.schema)}" ${selected.has(t.id) ? "checked" : ""} />
          <span>${esc(t.id)}</span>
        </label>`
      )
      .join("");

    // Quick-select by schema buttons
    const quickBar = document.getElementById("p5WaSchemaQuick");
    if ((state.schema.schemas || []).length > 1) {
      quickBar.innerHTML =
        `<span class="hint">Quick select schema:</span>` +
        state.schema.schemas
          .map((s) => `<button type="button" data-quick-schema="${esc(s)}">+ ${esc(s)}</button>`)
          .join("");
      quickBar.querySelectorAll("[data-quick-schema]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = btn.dataset.quickSchema;
          grid.querySelectorAll(`input[data-schema="${CSS.escape(target)}"]`).forEach((cb) => (cb.checked = true));
          if (!nameInput.value.trim()) nameInput.value = target.charAt(0).toUpperCase() + target.slice(1);
        });
      });
    } else {
      quickBar.innerHTML = "";
    }

    waModal.classList.remove("hidden");
    nameInput.focus();
  }

  document.getElementById("btnSaveP5Wa").addEventListener("click", () => {
    const name = document.getElementById("p5WaNameInput").value.trim();
    if (!name || name === "All") return;
    const ids = Array.from(waModal.querySelectorAll("#p5WaTableGrid input:checked")).map((cb) => cb.value);
    if (!ids.length) return;

    if (editingAreaOldName && editingAreaOldName !== name) {
      delete state.workAreas[editingAreaOldName];
    }
    state.workAreas[name] = ids;
    state.activeWorkArea = name;
    waModal.classList.add("hidden");
    renderWorkAreaTabs();
    applyAll();
    document.getElementById("btnFit")?.click();
  });

  function renderWorkAreaTabs() {
    if (!state.schema || state.schema.error) {
      waTabsEl.innerHTML = "";
      return;
    }

    const total = state.schema.tables.length;
    const html = [
      `<span class="p5-wa-label">Work Areas</span>`,
      `<button type="button" class="p5-wa-tab ${state.activeWorkArea === "All" ? "active" : ""}" data-wa="All">All (${total})</button>`
    ];

    Object.keys(state.workAreas)
      .sort()
      .forEach((name) => {
        const count = (state.workAreas[name] || []).length;
        const active = state.activeWorkArea === name ? "active" : "";
        html.push(
          `<span class="p5-wa-tab ${active}" data-wa="${esc(name)}">
            <span>${esc(name)} (${count})</span>
            <button type="button" class="p5-wa-mini-btn" data-wa-edit="${esc(name)}" title="Edit area">✎</button>
            <button type="button" class="p5-wa-mini-btn" data-wa-del="${esc(name)}" title="Delete area">✕</button>
          </span>`
        );
      });

    html.push(`<button type="button" id="btnP5AddArea" class="p5-wa-tab">+ Area</button>`);
    waTabsEl.innerHTML = html.join("");

    waTabsEl.querySelectorAll("[data-wa]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-wa-edit]") || e.target.closest("[data-wa-del]")) return;
        state.activeWorkArea = el.dataset.wa;
        renderWorkAreaTabs();
        applyAll();
        document.getElementById("btnFit")?.click();
      });
    });

    waTabsEl.querySelectorAll("[data-wa-edit]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openWorkAreaModal(btn.dataset.waEdit);
      });
    });

    waTabsEl.querySelectorAll("[data-wa-del]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const name = btn.dataset.waDel;
        delete state.workAreas[name];
        if (state.activeWorkArea === name) state.activeWorkArea = "All";
        renderWorkAreaTabs();
        applyAll();
      });
    });

    document.getElementById("btnP5AddArea")?.addEventListener("click", () => openWorkAreaModal(null));
  }

  // --- 4. Theme Sync ---
  function applyTheme() {
    document.body.classList.remove("kes-theme-auto", "kes-theme-dark", "kes-theme-light");
    document.body.classList.add(`kes-theme-${state.theme}`);
    btnTheme.textContent =
      state.theme === "light" ? "☀️ Light" : state.theme === "dark" ? "🌙 Dark" : "🌓 Auto";
  }

  btnTheme.addEventListener("click", () => {
    const order = ["auto", "light", "dark"];
    state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
    applyTheme();
  });

  // --- 5. Compact Mode & Orthogonal Routing Controls ---
  compactSelect.addEventListener("change", () => {
    state.compactMode = compactSelect.value;
    applyCompactMode();
    scheduleEdgePass();
  });

  btnRouting.addEventListener("click", () => {
    state.routing = state.routing === "curved" ? "orthogonal" : "curved";
    syncRoutingBtn();
    scheduleEdgePass();
  });

  function syncRoutingBtn() {
    const isOrtho = state.routing === "orthogonal";
    btnRouting.textContent = isOrtho ? "📐 Orthogonal" : "📐 Curved";
    btnRouting.classList.toggle("active", isOrtho);
  }

  // --- 6. Card Visibility (Work Areas + Collapsed Schemas + Compact Mode + Widths) ---
  function getActiveAreaSet() {
    if (state.activeWorkArea === "All" || !state.workAreas[state.activeWorkArea]) return null;
    return new Set(state.workAreas[state.activeWorkArea]);
  }

  function applyCardWidths() {
    nodeLayer.querySelectorAll(".table-card").forEach((card) => {
      const w = state.widths.get(card.dataset.table);
      if (w) {
        card.style.width = `${w}px`;
        card.style.minWidth = `${w}px`;
      }
    });
  }

  function applyCompactMode() {
    const mode = state.compactMode;
    nodeLayer.querySelectorAll(".table-card").forEach((card) => {
      card.querySelectorAll(".col-row").forEach((row) => {
        if (mode === "all") {
          row.classList.remove("p5-compact-hidden");
        } else if (mode === "headers") {
          row.classList.add("p5-compact-hidden");
        } else if (mode === "keys") {
          const isKey = Boolean(row.querySelector(".tag.pk, .tag.fk"));
          row.classList.toggle("p5-compact-hidden", !isKey);
        }
      });
      card.querySelectorAll(".p4-part-footer").forEach((f) => {
        f.classList.toggle("p5-compact-hidden", mode === "headers");
      });
    });
  }

  function applyWorkAreaAndSchemaVisibility() {
    if (!state.schema || state.schema.error) return;
    const areaSet = getActiveAreaSet();
    const tblById = new Map(state.schema.tables.map((t) => [t.id, t]));

    nodeLayer.querySelectorAll(".table-card").forEach((card) => {
      const id = card.dataset.table;
      const tbl = tblById.get(id);
      if (!tbl) return;

      const hiddenByArea = Boolean(areaSet && !areaSet.has(id));
      const hiddenBySchema = state.collapsedSchemas.has(tbl.schema);

      card.classList.toggle("p5-area-hidden", hiddenByArea);
      card.classList.toggle("p5-schema-hidden", hiddenBySchema);
    });
  }

  // --- 7. Collapsible Schema Boxes ---
  function snapshotSchemaBounds(schemaName) {
    if (!state.schema) return { x: 60, y: 60, w: 230, h: 64 };
    const areaSet = getActiveAreaSet();
    let minX = Infinity, minY = Infinity;
    state.schema.tables.forEach((t) => {
      if (t.schema !== schemaName) return;
      if (areaSet && !areaSet.has(t.id)) return;
      const card = nodeLayer.querySelector(`.table-card[data-table="${CSS.escape(t.id)}"]`);
      if (!card) return;
      minX = Math.min(minX, parseFloat(card.style.left) || card.offsetLeft || 60);
      minY = Math.min(minY, parseFloat(card.style.top) || card.offsetTop || 60);
    });
    return {
      x: Number.isFinite(minX) ? minX : 60,
      y: Number.isFinite(minY) ? minY : 60,
      w: 235,
      h: 64
    };
  }

  function enhanceSchemaBoxes() {
    if (isUpdatingSchemas || !state.schema || state.schema.error) return;
    isUpdatingSchemas = true;
    try {
      // Remove any stale collapsed pills
      schemaLayer.querySelectorAll(".p5-collapsed-schema-box").forEach((el) => el.remove());

      const areaSet = getActiveAreaSet();
      const visibleSchemas = new Set();
      state.schema.tables.forEach((t) => {
        if (!areaSet || areaSet.has(t.id)) visibleSchemas.add(t.schema);
      });

      // Enhance existing expanded schema boxes from app.js
      schemaLayer.querySelectorAll(".schema-box").forEach((box) => {
        const lbl = box.querySelector(".schema-box-label");
        if (!lbl) return;
        const schemaName = (lbl.dataset.schemaName || lbl.textContent.replace(/^schema:\s*/i, "").trim());
        lbl.dataset.schemaName = schemaName;

        if (!visibleSchemas.has(schemaName) || state.collapsedSchemas.has(schemaName)) {
          box.style.display = "none";
          return;
        }
        box.style.display = "";

        // Recompute box bounds strictly from area-visible tables
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        state.schema.tables.forEach((t) => {
          if (t.schema !== schemaName || (areaSet && !areaSet.has(t.id))) return;
          const card = nodeLayer.querySelector(`.table-card[data-table="${CSS.escape(t.id)}"]`);
          if (!card) return;
          const lx = card.offsetLeft;
          const ty = card.offsetTop;
          minX = Math.min(minX, lx);
          minY = Math.min(minY, ty);
          maxX = Math.max(maxX, lx + card.offsetWidth);
          maxY = Math.max(maxY, ty + card.offsetHeight);
        });
        if (Number.isFinite(minX)) {
          const pad = 28;
          box.style.left = `${minX - pad}px`;
          box.style.top = `${minY - pad - 8}px`;
          box.style.width = `${maxX - minX + pad * 2}px`;
          box.style.height = `${maxY - minY + pad * 2 + 8}px`;
        }

        if (!lbl.querySelector(".p5-schema-collapse-btn")) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "p5-schema-collapse-btn";
          btn.textContent = "−";
          btn.title = `Collapse schema '${schemaName}'`;
          btn.addEventListener("mousedown", (e) => e.stopPropagation());
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            state.collapsedBoxes.set(schemaName, snapshotSchemaBounds(schemaName));
            state.collapsedSchemas.add(schemaName);
            applyAll();
          });
          lbl.appendChild(btn);
        }
      });

      // Render collapsed schema boxes with "+" expand button
      state.collapsedSchemas.forEach((schemaName) => {
        if (!visibleSchemas.has(schemaName)) return;
        const count = state.schema.tables.filter(
          (t) => t.schema === schemaName && (!areaSet || areaSet.has(t.id))
        ).length;
        if (!count) return;

        const rect = state.collapsedBoxes.get(schemaName) || snapshotSchemaBounds(schemaName);
        state.collapsedBoxes.set(schemaName, rect);

        const color = getSchemaColor(schemaName);
        const pill = document.createElement("div");
        pill.className = "p5-collapsed-schema-box";
        pill.dataset.collapsedSchema = schemaName;
        pill.style.left = `${rect.x}px`;
        pill.style.top = `${rect.y}px`;
        pill.style.color = color;
        pill.innerHTML = `
          <div>
            <div class="p5-collapsed-schema-title">schema: ${esc(schemaName)}</div>
            <div class="p5-collapsed-schema-meta">${count} table${count > 1 ? "s" : ""} collapsed</div>
          </div>
          <button type="button" class="p5-schema-collapse-btn" title="Expand schema '${esc(schemaName)}'">+</button>
        `;

        pill.addEventListener("mousedown", (e) => e.stopPropagation());
        pill.addEventListener("click", (e) => {
          e.stopPropagation();
          state.collapsedSchemas.delete(schemaName);
          applyAll();
        });
        schemaLayer.appendChild(pill);
      });
    } finally {
      isUpdatingSchemas = false;
    }
  }

  // --- 8. Viewport Culling & On-Demand Edge Rendering (500–1,000 Table Scale) ---
  function parseWorldTransform() {
    const tr = world.style.transform || "";
    const m = tr.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/);
    if (!m) return { panX: 0, panY: 0, zoom: 1 };
    return { panX: parseFloat(m[1]) || 0, panY: parseFloat(m[2]) || 0, zoom: parseFloat(m[3]) || 1 };
  }

  function getVisibleWorldRect() {
    const { panX, panY, zoom } = parseWorldTransform();
    const vr = viewport.getBoundingClientRect();
    const overscan = 380 / Math.max(zoom, 0.2);
    return {
      left: -panX / zoom - overscan,
      top: -panY / zoom - overscan,
      right: (vr.width - panX) / zoom + overscan,
      bottom: (vr.height - panY) / zoom + overscan
    };
  }

  function applyViewportCulling() {
    if (!state.schema || state.schema.error) return;
    const cards = Array.from(nodeLayer.querySelectorAll(".table-card"));
    const activeCards = cards.filter(
      (c) => !c.classList.contains("p5-area-hidden") && !c.classList.contains("p5-schema-hidden")
    );

    if (activeCards.length < CULLING_THRESHOLD) {
      cards.forEach((c) => c.classList.remove("p5-culled"));
      perfBadgeEl.classList.add("hidden");
      return new Set(activeCards.map((c) => c.dataset.table));
    }

    const vRect = getVisibleWorldRect();
    const visibleIds = new Set();

    activeCards.forEach((card) => {
      const x = parseFloat(card.style.left) || card.offsetLeft || 0;
      const y = parseFloat(card.style.top) || card.offsetTop || 0;
      const w = card.offsetWidth || 275;
      const h = card.offsetHeight || 160;
      const inView = !(x + w < vRect.left || x > vRect.right || y + h < vRect.top || y > vRect.bottom);
      card.classList.toggle("p5-culled", !inView);
      if (inView) visibleIds.add(card.dataset.table);
    });

    perfBadgeEl.textContent = `⚡ Virtualized: ${visibleIds.size}/${activeCards.length} visible`;
    perfBadgeEl.classList.remove("hidden");
    return visibleIds;
  }

  // --- 9. Orthogonal (90° Elbow) + Collapsed Schema + Compact Edge Rerouter ---
  function getEndpointAnchor(tableId, colName, tblById) {
    const tbl = tblById.get(tableId);
    if (!tbl) return null;

    if (state.collapsedSchemas.has(tbl.schema)) {
      const box = schemaLayer.querySelector(`.p5-collapsed-schema-box[data-collapsed-schema="${CSS.escape(tbl.schema)}"]`);
      const rect = state.collapsedBoxes.get(tbl.schema);
      const left = box ? box.offsetLeft : rect?.x || 60;
      const top = box ? box.offsetTop : rect?.y || 60;
      const width = box ? box.offsetWidth : 235;
      const height = box ? box.offsetHeight : 64;
      return { left, right: left + width, y: top + height / 2, collapsedSchema: tbl.schema };
    }

    const card = nodeLayer.querySelector(`.table-card[data-table="${CSS.escape(tableId)}"]`);
    if (!card || card.classList.contains("p5-area-hidden")) return null;

    const left = card.offsetLeft;
    const right = left + card.offsetWidth;
    const row = card.querySelector(`.col-row[data-col="${CSS.escape(tableId + "." + colName)}"]`);
    const rowVisible = row && !row.classList.contains("p5-compact-hidden");

    const y = rowVisible
      ? card.offsetTop + row.offsetTop + row.offsetHeight / 2
      : card.offsetTop + 18; // Snap cleanly to card header center in Compact Mode

    return { left, right, y, collapsedSchema: null };
  }

  function buildRoutedPath(a, b, idx) {
    const margin = 26;
    const stagger = ((idx % 5) - 2) * 10;

    if (state.routing === "orthogonal") {
      if (a.right + margin < b.left) {
        const midX = (a.right + b.left) / 2 + stagger;
        return {
          d: `M ${a.right} ${a.y} L ${midX} ${a.y} L ${midX} ${b.y} L ${b.left} ${b.y}`,
          midX,
          midY: (a.y + b.y) / 2
        };
      }
      if (b.right + margin < a.left) {
        const midX = (b.right + a.left) / 2 + stagger;
        return {
          d: `M ${a.left} ${a.y} L ${midX} ${a.y} L ${midX} ${b.y} L ${b.right} ${b.y}`,
          midX,
          midY: (a.y + b.y) / 2
        };
      }
      const outX = Math.max(a.right, b.right) + 52 + (idx % 4) * 14;
      return {
        d: `M ${a.right} ${a.y} L ${outX} ${a.y} L ${outX} ${b.y} L ${b.right} ${b.y}`,
        midX: outX,
        midY: (a.y + b.y) / 2
      };
    }

    // Curved Bezier
    let x1, x2, cx1, cx2;
    if (a.right + margin < b.left) {
      x1 = a.right; x2 = b.left;
      const bend = Math.max(60, (x2 - x1) * 0.45);
      cx1 = x1 + bend; cx2 = x2 - bend;
    } else if (b.right + margin < a.left) {
      x1 = a.left; x2 = b.right;
      const bend = Math.max(60, (x1 - x2) * 0.45);
      cx1 = x1 - bend; cx2 = x2 + bend;
    } else {
      x1 = a.right; x2 = b.right;
      const loopOut = Math.max(a.right, b.right) + 85;
      cx1 = loopOut; cx2 = loopOut;
    }
    return {
      d: `M ${x1} ${a.y} C ${cx1} ${a.y}, ${cx2} ${b.y}, ${x2} ${b.y}`,
      midX: 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2,
      midY: 0.125 * a.y + 0.375 * a.y + 0.375 * b.y + 0.125 * b.y
    };
  }

  function updateEdgesAndLabels(visibleIds = null) {
    if (isUpdatingEdges || !state.schema || state.schema.error) return;
    isUpdatingEdges = true;
    try {
      const validRels = (state.schema.relations || []).filter((r) => !r.broken);
      const paths = Array.from(edgeLayer.querySelectorAll(":scope > path:not(.p4-inferred-el)"));
      const labels = Array.from(labelLayer.querySelectorAll(":scope > g:not(.p4-inferred-el)"));
      const tblById = new Map(state.schema.tables.map((t) => [t.id, t]));
      const areaSet = getActiveAreaSet();
      const useCulling = Boolean(visibleIds && state.schema.tables.length >= CULLING_THRESHOLD);

      validRels.forEach((rel, idx) => {
        const pathEl = paths[idx];
        const lblEl = labels[idx];
        if (!pathEl) return;

        // Filter out edges excluded by Work Area
        if (areaSet && (!areaSet.has(rel.fromId) || !areaSet.has(rel.toId))) {
          pathEl.style.display = "none";
          if (lblEl) lblEl.style.display = "none";
          return;
        }

        const fromTbl = tblById.get(rel.fromId);
        const toTbl = tblById.get(rel.toId);
        if (!fromTbl || !toTbl) return;

        // Hide edges fully inside the same collapsed schema
        if (fromTbl.schema === toTbl.schema && state.collapsedSchemas.has(fromTbl.schema)) {
          pathEl.style.display = "none";
          if (lblEl) lblEl.style.display = "none";
          return;
        }

        // On-demand edge culling when both endpoints are off-screen
        if (
          useCulling &&
          !state.collapsedSchemas.has(fromTbl.schema) &&
          !state.collapsedSchemas.has(toTbl.schema) &&
          !visibleIds.has(rel.fromId) &&
          !visibleIds.has(rel.toId)
        ) {
          pathEl.style.display = "none";
          if (lblEl) lblEl.style.display = "none";
          return;
        }

        pathEl.style.display = "";
        if (lblEl) lblEl.style.display = "";

        // Preserve Pillar 4's self-referential corner loops unless schema is collapsed
        if (rel.isSelfRef && !state.collapsedSchemas.has(fromTbl.schema)) return;

        const a = getEndpointAnchor(rel.fromId, rel.fromCol, tblById);
        const b = getEndpointAnchor(rel.toId, rel.toCol, tblById);
        if (!a || !b) return;

        const needsReroute =
          state.routing === "orthogonal" ||
          state.compactMode !== "all" ||
          state.collapsedSchemas.size > 0;

        if (!needsReroute) return;

        const routed = buildRoutedPath(a, b, idx);
        pathEl.setAttribute("d", routed.d);

        if (lblEl) {
          const rect = lblEl.querySelector("rect");
          const txt = lblEl.querySelector("text");
          if (rect && txt) {
            const w = Number(rect.getAttribute("width")) || 46;
            rect.setAttribute("x", String(routed.midX - w / 2));
            rect.setAttribute("y", String(routed.midY - 9));
            txt.setAttribute("x", String(routed.midX));
            txt.setAttribute("y", String(routed.midY + 3.4));
          }
        }
      });
    } finally {
      isUpdatingEdges = false;
    }
  }

  function scheduleEdgePass() {
    if (rafEdgeId) cancelAnimationFrame(rafEdgeId);
    rafEdgeId = requestAnimationFrame(() => {
      rafEdgeId = null;
      const vis = applyViewportCulling();
      updateEdgesAndLabels(vis);
    });
  }

  function scheduleCullPass() {
    if (rafCullId) cancelAnimationFrame(rafCullId);
    rafCullId = requestAnimationFrame(() => {
      rafCullId = null;
      const vis = applyViewportCulling();
      if (state.schema && state.schema.tables.length >= CULLING_THRESHOLD) {
        updateEdgesAndLabels(vis);
      }
    });
  }

  function applyAll() {
    applyCardWidths();
    applyWorkAreaAndSchemaVisibility();
    applyCompactMode();
    enhanceSchemaBoxes();
    const vis = applyViewportCulling();
    updateEdgesAndLabels(vis);
  }

  // --- 10. Sync Color/Lock Clicks & Intercept Save Layout for Full Pillar 5 Persistence ---
  nodeLayer.addEventListener("click", (e) => {
    const card = e.target.closest(".table-card");
    if (!card) return;
    const tid = card.dataset.table;

    if (e.target.closest('.icon-btn[title*="color"]')) {
      const cur = state.colors.get(tid) || "";
      const next = TABLE_PALETTE[(TABLE_PALETTE.indexOf(cur) + 1) % TABLE_PALETTE.length];
      if (next) state.colors.set(tid, next);
      else state.colors.delete(tid);
    } else if (e.target.closest(".card-lock-btn") && !btnLockAll.classList.contains("locked")) {
      if (state.locked.has(tid)) state.locked.delete(tid);
      else state.locked.add(tid);
    }
  });

  function collectFullLayout() {
    const positions = {};
    nodeLayer.querySelectorAll(".table-card").forEach((card) => {
      const tid = card.dataset.table;
      positions[tid] = [
        Math.round(parseFloat(card.style.left) || card.offsetLeft || 0),
        Math.round(parseFloat(card.style.top) || card.offsetTop || 0)
      ];
    });

    const colors = {};
    state.colors.forEach((hex, id) => { if (hex) colors[id] = hex; });

    const widths = {};
    state.widths.forEach((w, id) => { if (w) widths[id] = Math.round(w); });

    const notes = Array.from(noteLayer.querySelectorAll(".sticky-note")).map((el, idx) => ({
      id: `note_${idx + 1}`,
      x: Math.round(parseFloat(el.style.left) || el.offsetLeft || 0),
      y: Math.round(parseFloat(el.style.top) || el.offsetTop || 0),
      text: el.querySelector("textarea")?.value || ""
    }));

    return {
      positions,
      locked: Array.from(state.locked),
      colors,
      notes,
      widths,
      workAreas: state.workAreas,
      activeWorkArea: state.activeWorkArea,
      collapsedSchemas: Array.from(state.collapsedSchemas),
      compactMode: state.compactMode,
      routing: state.routing,
      theme: state.theme
    };
  }

  function restoreLayoutSnapshot(snap) {
    if (!snap) return;
    if (snap.positions) {
      Object.entries(snap.positions).forEach(([id, coords]) => {
        const card = nodeLayer.querySelector(`.table-card[data-table="${CSS.escape(id)}"]`);
        if (card && Array.isArray(coords) && coords.length === 2) {
          card.style.left = `${coords[0]}px`;
          card.style.top = `${coords[1]}px`;
        }
      });
    }
    state.locked = new Set(snap.locked || []);
    state.colors = new Map(Object.entries(snap.colors || {}));
    state.widths = new Map(Object.entries(snap.widths || {}).map(([k, v]) => [k, Number(v)]));
    state.workAreas = snap.workAreas ? JSON.parse(JSON.stringify(snap.workAreas)) : {};
    state.activeWorkArea = snap.activeWorkArea || "All";
    state.collapsedSchemas = new Set(snap.collapsedSchemas || []);
    state.compactMode = snap.compactMode || "all";
    state.routing = snap.routing || "curved";
    if (snap.theme) state.theme = snap.theme;

    // Apply visual colors & locks on cards
    const globalLocked = btnLockAll.classList.contains("locked");
    nodeLayer.querySelectorAll(".table-card").forEach((card) => {
      const id = card.dataset.table;
      const locked = globalLocked || state.locked.has(id);
      card.classList.toggle("is-locked", locked);
      const lBtn = card.querySelector(".card-lock-btn");
      if (lBtn) lBtn.textContent = locked ? "🔒" : "🔓";
      const hdr = card.querySelector(".table-header");
      if (hdr) hdr.style.background = state.colors.get(id) || "";
      if (!state.widths.has(id)) {
        card.style.width = "";
        card.style.minWidth = "";
      }
    });

    compactSelect.value = state.compactMode;
    syncRoutingBtn();
    applyTheme();
    renderWorkAreaTabs();
    applyAll();
  }

  // Intercept Save Layout in capture phase so Pillar 5 fields persist cleanly
  btnSaveLayout.addEventListener(
    "click",
    (e) => {
      if (!state.schema || state.schema.error) return;
      e.stopImmediatePropagation();
      vscode.postMessage({
        type: "saveLayout",
        dialect: state.schema.dialect,
        layout: collectFullLayout()
      });
    },
    true
  );

  // --- 11. Observers & Incoming Schema Sync ---
  new MutationObserver(() => scheduleCullPass()).observe(world, {
    attributes: true,
    attributeFilter: ["style"]
  });

  new MutationObserver(() => {
    if (!isUpdatingSchemas) enhanceSchemaBoxes();
  }).observe(schemaLayer, { childList: true });

  new MutationObserver(() => {
    if (!isUpdatingEdges) scheduleEdgePass();
  }).observe(edgeLayer, { childList: true });

  new MutationObserver(() => {
    applyCardWidths();
    applyWorkAreaAndSchemaVisibility();
    applyCompactMode();
  }).observe(nodeLayer, { childList: true });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.type === "schemaUpdate") {
      state.schema = msg.payload;

      if (!state.loadedLayoutOnce && state.schema?.savedLayout) {
        state.loadedLayoutOnce = true;
        const sl = state.schema.savedLayout;
        if (sl.locked) state.locked = new Set(sl.locked);
        if (sl.colors) state.colors = new Map(Object.entries(sl.colors));
        if (sl.widths) Object.entries(sl.widths).forEach(([k, v]) => state.widths.set(k, Number(v)));
        if (sl.workAreas) state.workAreas = sl.workAreas;
        if (sl.activeWorkArea) state.activeWorkArea = sl.activeWorkArea;
        if (sl.collapsedSchemas) state.collapsedSchemas = new Set(sl.collapsedSchemas);
        if (sl.compactMode) state.compactMode = sl.compactMode;
        if (sl.routing) state.routing = sl.routing;
        if (sl.theme) state.theme = sl.theme;

        compactSelect.value = state.compactMode;
        syncRoutingBtn();
        applyTheme();
      }

      renderWorkAreaTabs();
      setTimeout(applyAll, 0);
    }
  });

  // Expose bridge for Pillar 5C (Card Resize, Drag-FK & Undo/Redo)
  window.KES_P5 = {
    state,
    applyAll,
    scheduleEdgePass,
    collectFullLayout,
    restoreLayoutSnapshot
  };

  applyTheme();
})();