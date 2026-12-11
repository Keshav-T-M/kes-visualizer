function singularize(word) {
  const w = String(word || "").toLowerCase();
  if (w.length <= 2) return w;
  if (w.endsWith("ies") && w.length > 3) return w.slice(0, -3) + "y";
  if (/(ches|shes|xes|zes|ses)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

function getTypeFamily(sqlType) {
  const t = String(sqlType || "").toUpperCase();
  if (/UUID|UNIQUEIDENTIFIER/.test(t)) return "uuid";
  if (/INT|SERIAL|NUMBER|BIGINT|SMALLINT|TINYINT/.test(t)) return "int";
  if (/CHAR|TEXT|STRING|CLOB/.test(t)) return "string";
  if (/NUMERIC|DECIMAL|FLOAT|DOUBLE|REAL/.test(t)) return "numeric";
  return t.replace(/\(.*\)/g, "").trim().toLowerCase();
}

function typesCompatible(a, b) {
  const fa = getTypeFamily(a);
  const fb = getTypeFamily(b);
  if (!fa || !fb) return { ok: true, exact: false };
  if (fa === fb) return { ok: true, exact: true };
  if ((fa === "uuid" && fb === "string") || (fa === "string" && fb === "uuid")) {
    return { ok: true, exact: false };
  }
  return { ok: false, exact: false };
}

function extractColumnStem(colName) {
  const snake = colName.match(/^(.+?)_(id|uuid|guid|code|key)$/i);
  if (snake) return { stem: snake[1].toLowerCase(), suffix: snake[2].toLowerCase() };

  const camel = colName.match(/^(.+?)(Id|Uuid|Guid|Code|Key)$/);
  if (camel && camel[1].length >= 2) {
    const snakeStem = camel[1].replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    return { stem: snakeStem, suffix: camel[2].toLowerCase() };
  }
  return null;
}

const SELF_REF_STEMS = new Set(["parent", "manager", "supervisor", "reports_to", "referred_by", "reply_to"]);

function inferLegacyRelations(tables, explicitRelations) {
  const nonViews = (tables || []).filter((t) => !t.isView);
  const explicitSet = new Set(
    (explicitRelations || []).map((r) => `${r.fromId.toLowerCase()}.${r.fromCol.toLowerCase()}`)
  );

  // Index candidate target tables and their primary identifier columns
  const targetMeta = nonViews.map((t) => {
    const pks = t.columns.filter((c) => c.pk);
    const primaryCol = pks.length === 1 ? pks[0] : t.columns.find((c) => /^id$/i.test(c.name)) || pks[0] || null;
    const normName = t.name.toLowerCase();
    return {
      table: t,
      normName,
      singularName: singularize(normName),
      primaryCol
    };
  });

  const inferred = [];
  const seen = new Set();

  for (const srcTbl of nonViews) {
    const srcPrimary = targetMeta.find((tm) => tm.table.id === srcTbl.id)?.primaryCol;

    for (const col of srcTbl.columns) {
      const colLower = col.name.toLowerCase();
      const srcSig = `${srcTbl.id.toLowerCase()}.${colLower}`;

      if (col.fk || explicitSet.has(srcSig)) continue;
      if (colLower === "id" || colLower === "uuid") continue;

      let best = null;
      const stemInfo = extractColumnStem(col.name);

      if (stemInfo) {
        const { stem, suffix } = stemInfo;
        const stemSingular = singularize(stem);

        for (const tm of targetMeta) {
          if (!tm.primaryCol) continue;
          const tCol =
            tm.table.columns.find((c) => c.name.toLowerCase() === suffix && (c.pk || c.unique)) ||
            tm.primaryCol;
          const compat = typesCompatible(col.type, tCol.type);
          if (!compat.ok) continue;

          let score = 0;
          let reason = "";

          if (stem === tm.normName || stemSingular === tm.singularName) {
            score = 60;
            reason = `Exact name match ('${col.name}' → '${tm.table.id}.${tCol.name}')`;
          } else if (
            stem.includes("_") &&
            (stem.endsWith(`_${tm.singularName}`) || stem.endsWith(`_${tm.normName}`))
          ) {
            score = 45;
            reason = `Suffix match ('${col.name}' → '${tm.table.id}.${tCol.name}')`;
          }

          if (score > 0) {
            if (compat.exact) score += 25;
            if (col.indexed) score += 10;
            if (tm.table.schema === srcTbl.schema) score += 5;
            if (!best || score > best.score) {
              best = { target: tm.table, targetCol: tCol, score, reason };
            }
          }
        }

        // Fallback to self-reference for parent_id / manager_id when no separate table matches
        if (!best && srcPrimary && SELF_REF_STEMS.has(stem)) {
          const compat = typesCompatible(col.type, srcPrimary.type);
          if (compat.ok) {
            best = {
              target: srcTbl,
              targetCol: srcPrimary,
              score: compat.exact ? 75 : 55,
              reason: `Self-reference pattern ('${col.name}' → '${srcTbl.id}.${srcPrimary.name}')`
            };
          }
        }
      }

      // Non-id exact PK column name match across tables (e.g. dept_code -> departments.dept_code)
      if (!best && !col.pk) {
        for (const tm of targetMeta) {
          if (tm.table.id === srcTbl.id || !tm.primaryCol) continue;
          if (tm.primaryCol.name.toLowerCase() === colLower && colLower.length >= 4) {
            const compat = typesCompatible(col.type, tm.primaryCol.type);
            if (compat.ok) {
              const score = (compat.exact ? 70 : 50) + (col.indexed ? 10 : 0);
              if (!best || score > best.score) {
                best = {
                  target: tm.table,
                  targetCol: tm.primaryCol,
                  score,
                  reason: `Shared PK identifier ('${col.name}' matches PK of '${tm.table.id}')`
                };
              }
            }
          }
        }
      }

      if (best) {
        const dedup = `${srcTbl.id}.${col.name}->${best.target.id}.${best.targetCol.name}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);

        const safeFrom = srcTbl.name.replace(/[^A-Za-z0-9_]/g, "_");
        const safeCol = col.name.replace(/[^A-Za-z0-9_]/g, "_");
        const alterSql =
          `ALTER TABLE ${srcTbl.id}\n` +
          `    ADD CONSTRAINT fk_${safeFrom}_${safeCol}\n` +
          `    FOREIGN KEY (${col.name}) REFERENCES ${best.target.id}(${best.targetCol.name});`;

        inferred.push({
          fromId: srcTbl.id,
          fromCol: col.name,
          toId: best.target.id,
          toCol: best.targetCol.name,
          cardinality: col.unique || (col.pk && srcTbl.columns.filter((c) => c.pk).length === 1) ? "1:1" : "1:N",
          confidence: best.score >= 80 ? "high" : "medium",
          score: best.score,
          reason: best.reason,
          isSelfRef: srcTbl.id === best.target.id,
          alterSql,
          inferred: true
        });
      }
    }
  }

  return inferred;
}

module.exports = { inferLegacyRelations };