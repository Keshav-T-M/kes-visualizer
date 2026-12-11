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

/**
 * Produces a deterministic, Git-friendly layout object:
 * - Sorted table keys & locked IDs
 * - Integer coordinates
 * - Deterministic note IDs (strips random timestamps)
 */
function canonicalizeLayout(rawLayout) {
  const input = rawLayout && typeof rawLayout === "object" ? rawLayout : {};

  const positions = {};
  if (input.positions && typeof input.positions === "object") {
    Object.keys(input.positions)
      .sort()
      .forEach((id) => {
        const coords = input.positions[id];
        if (Array.isArray(coords) && coords.length === 2) {
          const x = Math.round(Number(coords[0]) || 0);
          const y = Math.round(Number(coords[1]) || 0);
          positions[id] = [x, y];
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

  const out = { v: LAYOUT_VERSION, positions };
  if (locked.length) out.locked = locked;
  if (Object.keys(colors).length) out.colors = colors;
  if (notes.length) out.notes = notes;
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
    // Attempt basic recovery: strip trailing semicolons/commas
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

    if (posChanged || lockChanged || colorChanged) {
      tableChanges.push({
        table: id,
        position: posChanged ? { from: p1 || null, to: p2 || null } : null,
        lock: lockChanged ? { from: oldLocked.has(id), to: newLocked.has(id) } : null,
        color: colorChanged ? { from: oldColors[id] || "default", to: newColors[id] || "default" } : null
      });
    }
  }

  const oldNotes = oldL.notes || [];
  const newNotes = newL.notes || [];
  const notesChanged = JSON.stringify(oldNotes) !== JSON.stringify(newNotes);

  return {
    hasChanges: tableChanges.length > 0 || notesChanged,
    tableChanges,
    notesSummary: notesChanged ? { fromCount: oldNotes.length, toCount: newNotes.length } : null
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