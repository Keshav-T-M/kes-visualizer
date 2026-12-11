const fs = require("fs");

const LAYOUT_LINE_REGEX = /^(?:--|\/\/|#)\s*@kes-layout\s*:\s*(\{.*\})\s*$/m;
const LAYOUT_VERSION = 1;

function getCommentPrefix(dialect) {
  if (dialect === "prisma" || dialect === "drizzle") return "//";
  if (dialect === "sqlalchemy") return "#";
  return "--";
}

function getSidecarPath(filePath) {
  return `${filePath}.kes.json`;
}

function canonicalizeLayout(rawLayout) {
  const input = rawLayout && typeof rawLayout === "object" ? rawLayout : {};

  const positions = {};
  if (input.positions && typeof input.positions === "object") {
    Object.keys(input.positions)
      .sort()
      .forEach((id) => {
        const coords = input.positions[id];
        if (Array.isArray(coords) && coords.length === 2) {
          positions[id] = [Math.round(Number(coords[0]) || 0), Math.round(Number(coords[1]) || 0)];
        }
      });
  }

  const locked = Array.isArray(input.locked)
    ? Array.from(new Set(input.locked.map(String))).sort()
    : [];

  const colors = {};
  if (input.colors && typeof input.colors === "object") {
    Object.keys(input.colors)
      .sort()
      .forEach((id) => {
        if (input.colors[id]) colors[id] = String(input.colors[id]);
      });
  }

  const notes = Array.isArray(input.notes)
    ? input.notes
        .filter((n) => n && typeof n === "object")
        .map((n) => ({
          x: Math.round(Number(n.x) || 0),
          y: Math.round(Number(n.y) || 0),
          text: String(n.text || "")
        }))
        .sort((a, b) => a.y - b.y || a.x - b.x || a.text.localeCompare(b.text))
        .map((n, idx) => ({ id: `note_${idx + 1}`, x: n.x, y: n.y, text: n.text }))
    : [];

  // Pillar 5 persisted canvas preferences (only included when non-default for clean Git diffs)
  const widths = {};
  if (input.widths && typeof input.widths === "object") {
    Object.keys(input.widths)
      .sort()
      .forEach((id) => {
        const w = Math.round(Number(input.widths[id]) || 0);
        if (w >= 220 && w <= 760) widths[id] = w;
      });
  }

  const workAreas = {};
  if (input.workAreas && typeof input.workAreas === "object") {
    Object.keys(input.workAreas)
      .sort()
      .forEach((areaName) => {
        const cleanName = String(areaName || "").trim();
        if (!cleanName || cleanName === "All") return;
        const list = Array.isArray(input.workAreas[areaName])
          ? Array.from(new Set(input.workAreas[areaName].map(String))).sort()
          : [];
        if (list.length) workAreas[cleanName] = list;
      });
  }

  const collapsedSchemas = Array.isArray(input.collapsedSchemas)
    ? Array.from(new Set(input.collapsedSchemas.map(String))).sort()
    : [];

  const out = { v: LAYOUT_VERSION, positions };
  if (locked.length) out.locked = locked;
  if (Object.keys(colors).length) out.colors = colors;
  if (notes.length) out.notes = notes;
  if (Object.keys(widths).length) out.widths = widths;
  if (Object.keys(workAreas).length) out.workAreas = workAreas;
  if (input.activeWorkArea && input.activeWorkArea !== "All" && workAreas[input.activeWorkArea]) {
    out.activeWorkArea = String(input.activeWorkArea);
  }
  if (collapsedSchemas.length) out.collapsedSchemas = collapsedSchemas;
  if (input.compactMode === "keys" || input.compactMode === "headers") {
    out.compactMode = input.compactMode;
  }
  if (input.routing === "orthogonal") {
    out.routing = "orthogonal";
  }
  if (input.theme === "dark" || input.theme === "light") {
    out.theme = input.theme;
  }

  return out;
}

function serializeLayout(layoutObj) {
  return JSON.stringify(canonicalizeLayout(layoutObj));
}

function extractSavedLayout(rawText) {
  const m = String(rawText || "").match(LAYOUT_LINE_REGEX);
  if (!m) return null;
  try {
    return canonicalizeLayout(JSON.parse(m[1]));
  } catch {
    return null;
  }
}

function recoverLayout(rawText) {
  const m = String(rawText || "").match(/^(?:--|\/\/|#)\s*@kes-layout\s*:\s*(.*)$/m);
  if (!m) return { found: false, recovered: null, warning: "No @kes-layout comment found." };
  const rawJson = m[1].trim();
  try {
    return { found: true, valid: true, recovered: canonicalizeLayout(JSON.parse(rawJson)) };
  } catch (err) {
    const cleaned = rawJson.replace(/;+\s*$/, "").replace(/,\s*([}\]])/g, "$1");
    try {
      return {
        found: true,
        valid: false,
        recovered: canonicalizeLayout(JSON.parse(cleaned)),
        warning: `Recovered malformed @kes-layout (${err.message}).`
      };
    } catch {
      return {
        found: true,
        valid: false,
        recovered: canonicalizeLayout({}),
        warning: "Corrupted @kes-layout could not be parsed; reset to empty layout."
      };
    }
  }
}

function upsertLayoutComment(rawText, dialect, layoutObj) {
  const prefix = getCommentPrefix(dialect);
  const line = `${prefix} @kes-layout: ${serializeLayout(layoutObj)}`;
  if (LAYOUT_LINE_REGEX.test(rawText)) {
    return rawText.replace(LAYOUT_LINE_REGEX, line);
  }
  const trimmedEnd = rawText.replace(/\s*$/, "");
  return `${trimmedEnd}\n\n${line}\n`;
}

function readSidecarLayout(filePath) {
  const sidecarPath = getSidecarPath(filePath);
  if (!fs.existsSync(sidecarPath)) return null;
  try {
    return canonicalizeLayout(JSON.parse(fs.readFileSync(sidecarPath, "utf8")));
  } catch {
    return null;
  }
}

function writeSidecarLayout(filePath, layoutObj) {
  const sidecarPath = getSidecarPath(filePath);
  const canonical = canonicalizeLayout(layoutObj);
  fs.writeFileSync(sidecarPath, JSON.stringify(canonical, null, 2) + "\n", "utf8");
  return sidecarPath;
}

function computeLayoutDiff(oldRaw, newRaw) {
  const oldL = canonicalizeLayout(oldRaw);
  const newL = canonicalizeLayout(newRaw);
  const oldLocked = new Set(oldL.locked || []);
  const newLocked = new Set(newL.locked || []);
  const oldColors = oldL.colors || {};
  const newColors = newL.colors || {};
  const oldWidths = oldL.widths || {};
  const newWidths = newL.widths || {};

  const allTables = Array.from(
    new Set([...Object.keys(oldL.positions || {}), ...Object.keys(newL.positions || {})])
  ).sort();

  const tableChanges = [];
  for (const id of allTables) {
    const p1 = oldL.positions[id];
    const p2 = newL.positions[id];
    const posChanged = JSON.stringify(p1) !== JSON.stringify(p2);
    const lockChanged = oldLocked.has(id) !== newLocked.has(id);
    const colorChanged = (oldColors[id] || "") !== (newColors[id] || "");
    const widthChanged = (oldWidths[id] || 0) !== (newWidths[id] || 0);

    if (posChanged || lockChanged || colorChanged || widthChanged) {
      tableChanges.push({
        table: id,
        position: posChanged ? { from: p1 || null, to: p2 || null } : null,
        lock: lockChanged ? { from: oldLocked.has(id), to: newLocked.has(id) } : null,
        color: colorChanged ? { from: oldColors[id] || "default", to: newColors[id] || "default" } : null,
        width: widthChanged ? { from: oldWidths[id] || "auto", to: newWidths[id] || "auto" } : null
      });
    }
  }

  const oldNotes = oldL.notes || [];
  const newNotes = newL.notes || [];
  const notesChanged = JSON.stringify(oldNotes) !== JSON.stringify(newNotes);
  const areasChanged = JSON.stringify(oldL.workAreas || {}) !== JSON.stringify(newL.workAreas || {});

  return {
    hasChanges: tableChanges.length > 0 || notesChanged || areasChanged,
    tableChanges,
    notesSummary: notesChanged ? { fromCount: oldNotes.length, toCount: newNotes.length } : null,
    workAreasChanged: areasChanged
  };
}

module.exports = {
  LAYOUT_LINE_REGEX,
  getCommentPrefix,
  getSidecarPath,
  canonicalizeLayout,
  serializeLayout,
  extractSavedLayout,
  recoverLayout,
  upsertLayoutComment,
  readSidecarLayout,
  writeSidecarLayout,
  computeLayoutDiff
};