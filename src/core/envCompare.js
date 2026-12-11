function indexBy(arr, keyFn) {
  const map = new Map();
  for (const item of arr || []) {
    map.set(keyFn(item), item);
  }
  return map;
}

function sigFk(r) {
  return `${r.fromId.toLowerCase()}.${r.fromCol.toLowerCase()}->${r.toId.toLowerCase()}.${r.toCol.toLowerCase()}`;
}

function sigIndex(i) {
  return `${i.tableKey}:${(i.columns || []).join(",")}:${i.unique ? "U" : "N"}:${i.method || "btree"}`;
}

function sigTrigger(tr) {
  return `${tr.tableKey}:${tr.name.toLowerCase()}`;
}

function sigPolicy(p) {
  return `${p.tableKey}:${p.name.toLowerCase()}`;
}

function sigPrivilege(p) {
  const target = p.tableKey || p.target || p.schema || "*";
  const privs = (p.privileges || [])
    .map((x) => `${x.op}${x.columns ? `(${x.columns.slice().sort().join(",")})` : ""}`)
    .sort()
    .join("+");
  const roles = (p.roles || []).slice().sort().join(",");
  return `${p.action}|${p.scope}|${target}|${privs}|${roles}`;
}

function compareEnvironmentSnapshots(sourceEnv, targetEnv) {
  const srcName = sourceEnv?.name || "Source";
  const dstName = targetEnv?.name || "Target";
  const src = sourceEnv?.schema;
  const dst = targetEnv?.schema;

  if (!src || src.error) return { error: `${srcName} snapshot invalid: ${src?.error || "missing schema"}` };
  if (!dst || dst.error) return { error: `${dstName} snapshot invalid: ${dst?.error || "missing schema"}` };

  // 1. Tables, Views & Columns
  const srcTables = indexBy(src.tables, (t) => t.id.toLowerCase());
  const dstTables = indexBy(dst.tables, (t) => t.id.toLowerCase());

  const missingInTarget = [];
  const extraInTarget = [];
  const columnChanges = [];
  const rlsChanges = [];

  for (const [key, sTbl] of srcTables.entries()) {
    const dTbl = dstTables.get(key);
    if (!dTbl) {
      missingInTarget.push(sTbl.id);
      continue;
    }

    if (Boolean(sTbl.rlsEnabled) !== Boolean(dTbl.rlsEnabled)) {
      rlsChanges.push({
        table: sTbl.id,
        sourceRls: Boolean(sTbl.rlsEnabled),
        targetRls: Boolean(dTbl.rlsEnabled)
      });
    }

    const sCols = indexBy(sTbl.columns, (c) => c.name.toLowerCase());
    const dCols = indexBy(dTbl.columns, (c) => c.name.toLowerCase());

    for (const [cKey, sc] of sCols.entries()) {
      const dc = dCols.get(cKey);
      if (!dc) {
        columnChanges.push({ table: sTbl.id, column: sc.name, kind: "missing_in_target", detail: `Missing in ${dstName} (${sc.type})` });
        continue;
      }
      const diffs = [];
      if (sc.type !== dc.type) diffs.push(`type: ${sc.type} vs ${dc.type}`);
      if (Boolean(sc.notNull) !== Boolean(dc.notNull)) diffs.push(`notNull: ${sc.notNull} vs ${dc.notNull}`);
      if (Boolean(sc.pk) !== Boolean(dc.pk)) diffs.push(`pk: ${sc.pk} vs ${dc.pk}`);
      if (Boolean(sc.unique) !== Boolean(dc.unique)) diffs.push(`unique: ${sc.unique} vs ${dc.unique}`);
      if ((sc.defaultVal || "") !== (dc.defaultVal || "")) diffs.push(`default: '${sc.defaultVal || ""}' vs '${dc.defaultVal || ""}'`);
      if ((sc.checkExpr || "") !== (dc.checkExpr || "")) diffs.push(`check: '${sc.checkExpr || ""}' vs '${dc.checkExpr || ""}'`);

      if (diffs.length) {
        columnChanges.push({ table: sTbl.id, column: sc.name, kind: "modified", detail: diffs.join("; ") });
      }
    }

    for (const [cKey, dc] of dCols.entries()) {
      if (!sCols.has(cKey)) {
        columnChanges.push({ table: dTbl.id, column: dc.name, kind: "extra_in_target", detail: `Only in ${dstName} (${dc.type})` });
      }
    }
  }

  for (const [key, dTbl] of dstTables.entries()) {
    if (!srcTables.has(key)) extraInTarget.push(dTbl.id);
  }

  // 2. Foreign Key Constraints
  const srcFks = indexBy((src.relations || []).filter((r) => !r.broken), sigFk);
  const dstFks = indexBy((dst.relations || []).filter((r) => !r.broken), sigFk);
  const fkDiffs = [];

  for (const [k, r] of srcFks.entries()) {
    const d = dstFks.get(k);
    if (!d) {
      fkDiffs.push({ kind: "missing_in_target", detail: `FK ${r.fromId}.${r.fromCol} → ${r.toId}.${r.toCol} missing in ${dstName}` });
    } else if ((r.onDelete || "") !== (d.onDelete || "")) {
      fkDiffs.push({ kind: "modified", detail: `FK ${r.fromId}.${r.fromCol} ON DELETE differs: '${r.onDelete || "default"}' vs '${d.onDelete || "default"}'` });
    }
  }
  for (const [k, r] of dstFks.entries()) {
    if (!srcFks.has(k)) {
      fkDiffs.push({ kind: "extra_in_target", detail: `FK ${r.fromId}.${r.fromCol} → ${r.toId}.${r.toCol} exists only in ${dstName}` });
    }
  }

  // 3. Indexes
  const srcIdxs = indexBy(src.indexes || [], sigIndex);
  const dstIdxs = indexBy(dst.indexes || [], sigIndex);
  const indexDiffs = [];

  for (const [k, idx] of srcIdxs.entries()) {
    if (!dstIdxs.has(k)) {
      indexDiffs.push({ kind: "missing_in_target", detail: `Index '${idx.name}' on ${idx.tableId}(${idx.columns.join(", ")}) missing in ${dstName}` });
    }
  }
  for (const [k, idx] of dstIdxs.entries()) {
    if (!srcIdxs.has(k)) {
      indexDiffs.push({ kind: "extra_in_target", detail: `Index '${idx.name}' on ${idx.tableId}(${idx.columns.join(", ")}) exists only in ${dstName}` });
    }
  }

  // 4. Triggers
  const srcTrigs = indexBy(src.triggers || [], sigTrigger);
  const dstTrigs = indexBy(dst.triggers || [], sigTrigger);
  const triggerDiffs = [];

  for (const [k, tr] of srcTrigs.entries()) {
    const d = dstTrigs.get(k);
    if (!d) {
      triggerDiffs.push({ kind: "missing_in_target", detail: `Trigger '${tr.name}' on ${tr.tableId} (${tr.timing} ${tr.events.join("/")}) missing in ${dstName}` });
    } else if (
      tr.timing !== d.timing ||
      tr.functionName !== d.functionName ||
      tr.events.slice().sort().join(",") !== d.events.slice().sort().join(",")
    ) {
      triggerDiffs.push({
        kind: "modified",
        detail: `Trigger '${tr.name}' on ${tr.tableId} differs: ${tr.timing} ${tr.events.join("/")} -> ${tr.functionName}() vs ${d.timing} ${d.events.join("/")} -> ${d.functionName}()`
      });
    }
  }
  for (const [k, tr] of dstTrigs.entries()) {
    if (!srcTrigs.has(k)) {
      triggerDiffs.push({ kind: "extra_in_target", detail: `Trigger '${tr.name}' on ${tr.tableId} exists only in ${dstName}` });
    }
  }

  // 5. RLS Policies
  const srcPols = indexBy(src.securityModel?.policies || [], sigPolicy);
  const dstPols = indexBy(dst.securityModel?.policies || [], sigPolicy);
  const policyDiffs = [];

  for (const [k, p] of srcPols.entries()) {
    const d = dstPols.get(k);
    if (!d) {
      policyDiffs.push({ kind: "missing_in_target", detail: `Policy '${p.name}' on ${p.tableName} (${p.command} TO ${p.roles.join(", ")}) missing in ${dstName}` });
    } else if (
      p.mode !== d.mode ||
      p.command !== d.command ||
      p.usingExpr !== d.usingExpr ||
      p.withCheckExpr !== d.withCheckExpr ||
      p.roles.slice().sort().join(",") !== d.roles.slice().sort().join(",")
    ) {
      policyDiffs.push({ kind: "modified", detail: `Policy '${p.name}' on ${p.tableName} definition differs between ${srcName} and ${dstName}` });
    }
  }
  for (const [k, p] of dstPols.entries()) {
    if (!srcPols.has(k)) {
      policyDiffs.push({ kind: "extra_in_target", detail: `Policy '${p.name}' on ${p.tableName} exists only in ${dstName}` });
    }
  }

  // 6. Explicit Privileges (GRANT / REVOKE)
  const srcPrivSet = new Set((src.securityModel?.privileges || []).map(sigPrivilege));
  const dstPrivSet = new Set((dst.securityModel?.privileges || []).map(sigPrivilege));
  const privilegeDiffs = [];

  for (const sig of srcPrivSet) {
    if (!dstPrivSet.has(sig)) privilegeDiffs.push({ kind: "missing_in_target", detail: `Privilege rule missing in ${dstName}: ${sig}` });
  }
  for (const sig of dstPrivSet) {
    if (!srcPrivSet.has(sig)) privilegeDiffs.push({ kind: "extra_in_target", detail: `Privilege rule only in ${dstName}: ${sig}` });
  }

  // 7. Enums
  const srcEnums = indexBy(src.enums || [], (e) => e.name.toLowerCase());
  const dstEnums = indexBy(dst.enums || [], (e) => e.name.toLowerCase());
  const enumDiffs = [];

  for (const [k, e] of srcEnums.entries()) {
    const d = dstEnums.get(k);
    if (!d) enumDiffs.push({ kind: "missing_in_target", detail: `Enum '${e.name}' missing in ${dstName}` });
    else if (e.values.join(",") !== d.values.join(",")) {
      enumDiffs.push({ kind: "modified", detail: `Enum '${e.name}' values differ: [${e.values.join(", ")}] vs [${d.values.join(", ")}]` });
    }
  }
  for (const [k, e] of dstEnums.entries()) {
    if (!srcEnums.has(k)) enumDiffs.push({ kind: "extra_in_target", detail: `Enum '${e.name}' exists only in ${dstName}` });
  }

  const totalDiffs =
    missingInTarget.length +
    extraInTarget.length +
    columnChanges.length +
    rlsChanges.length +
    fkDiffs.length +
    indexDiffs.length +
    triggerDiffs.length +
    policyDiffs.length +
    privilegeDiffs.length +
    enumDiffs.length;

  const report = {
    sourceName: srcName,
    targetName: dstName,
    sourceFile: src.file,
    targetFile: dst.file,
    isDrifted: totalDiffs > 0,
    totalDiffs,
    tables: { missingInTarget, extraInTarget },
    columns: columnChanges,
    foreignKeys: fkDiffs,
    indexes: indexDiffs,
    triggers: triggerDiffs,
    rls: rlsChanges,
    policies: policyDiffs,
    privileges: privilegeDiffs,
    enums: enumDiffs
  };

  report.reconciliationMarkdown = formatReconciliationMarkdown(report);
  return report;
}

function formatReconciliationMarkdown(rep) {
  const lines = [
    `# Environment Reconciliation Report: ${rep.sourceName} → ${rep.targetName}`,
    ``,
    `- **Source (${rep.sourceName}):** \`${rep.sourceFile}\``,
    `- **Target (${rep.targetName}):** \`${rep.targetFile}\``,
    `- **Status:** ${rep.isDrifted ? `⚠️ ${rep.totalDiffs} drift item(s) detected` : "✅ Environments are in sync"}`,
    `- **Safety Note:** Reconciliation report only — no automatic production changes are executed.`,
    ``
  ];

  const section = (title, items, fmt) => {
    if (!items.length) return;
    lines.push(`## ${title} (${items.length})`);
    items.forEach((it) => lines.push(`- ${fmt(it)}`));
    lines.push(``);
  };

  section(
    "Table Drift",
    [
      ...rep.tables.missingInTarget.map((t) => `Missing in ${rep.targetName}: \`${t}\``),
      ...rep.tables.extraInTarget.map((t) => `Extra (untracked) in ${rep.targetName}: \`${t}\``)
    ],
    (x) => x
  );
  section("Column Drift", rep.columns, (c) => `\`${c.table}.${c.column}\` — ${c.detail}`);
  section("Foreign Key Drift", rep.foreignKeys, (f) => f.detail);
  section("Index Drift", rep.indexes, (i) => i.detail);
  section("Trigger Drift", rep.triggers, (t) => t.detail);
  section(
    "RLS State Drift",
    rep.rls,
    (r) => `\`${r.table}\` RLS: ${rep.sourceName}=${r.sourceRls ? "ON" : "OFF"} vs ${rep.targetName}=${r.targetRls ? "ON" : "OFF"}`
  );
  section("RLS Policy Drift", rep.policies, (p) => p.detail);
  section("Privilege (GRANT/REVOKE) Drift", rep.privileges, (p) => p.detail);
  section("Enum Drift", rep.enums, (e) => e.detail);

  if (!rep.isDrifted) {
    lines.push(`No schema, index, trigger, policy, or privilege drift found between **${rep.sourceName}** and **${rep.targetName}**.`);
  }

  return lines.join("\n").trim() + "\n";
}

module.exports = { compareEnvironmentSnapshots, formatReconciliationMarkdown };