function generateRollbackHints(diff) {
  if (!diff) return ["- Commit this file to Git to auto-generate rollback hints from diff."];
  const hints = [];

  (diff.addedTables || []).forEach((t) => {
    hints.push(`- Rollback added table \`${t}\`: \`DROP TABLE IF EXISTS ${t};\``);
  });

  Object.entries(diff.tableDiffs || {}).forEach(([tbl, d]) => {
    (d.addedCols || []).forEach((c) => {
      hints.push(`- Rollback added column \`${tbl}.${c}\`: \`ALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${c};\``);
    });
    (d.modifiedCols || []).forEach((m) => {
      hints.push(`- Rollback type change on \`${tbl}.${m.name}\`: restore previous type \`${m.oldType}\` (verify data truncation).`);
    });
    (d.removedCols || []).forEach((c) => {
      hints.push(`- ⚠️ Irreversible drop \`${tbl}.${c}\`: requires pre-migration snapshot/backup to restore.`);
    });
  });

  (diff.removedTables || []).forEach((t) => {
    hints.push(`- ⚠️ Irreversible table drop \`${t}\`: requires pre-migration backup.`);
  });

  return hints.length ? hints : ["- No structural rollback steps required."];
}

function generatePrReviewMarkdown(ctx) {
  const { schema, diff = null, tsDrift = null, gitNote = "" } = ctx;
  const lines = [
    `## 🔍 KES Schema Review — \`${schema.file}\``,
    ``,
    `- **Dialect:** ${schema.dialectLabel}`,
    `- **Tables / Views:** ${schema.tables.length} | **Relationships:** ${schema.relations.length} | **Health Score:** ${schema.healthScore}/100`,
    ``
  ];

  // 1. Changed Objects
  lines.push(`### 1. Changed Objects`);
  if (!diff) {
    lines.push(gitNote || `_No Git HEAD baseline found — reviewing current snapshot (${schema.tables.length} tables)._`);
  } else {
    const changes = [];
    (diff.addedTables || []).forEach((t) => changes.push(`  + ${t} (new table)`));
    (diff.removedTables || []).forEach((t) => changes.push(`  - ${t} (dropped table)`));
    Object.entries(diff.tableDiffs || {}).forEach(([tbl, d]) => {
      (d.addedCols || []).forEach((c) => changes.push(`  + ${tbl}.${c}`));
      (d.modifiedCols || []).forEach((m) => changes.push(`  ~ ${tbl}.${m.name} (${m.oldType} -> ${m.newType})`));
      (d.removedCols || []).forEach((c) => changes.push(`  - ${tbl}.${c}`));
    });
    if (changes.length) {
      lines.push("```diff", ...changes, "```");
    } else {
      lines.push(`- No structural table/column changes compared to \`HEAD\`.`);
    }
  }
  lines.push(``);

  // 2. Security & Authorization Review
  const secIssues = (schema.healthIssues || []).filter((i) => i.category === "security");
  lines.push(`### 2. Security & Authorization Checks (GRANT + RLS)`);
  if (secIssues.length) {
    secIssues.forEach((i) => lines.push(`- **[${i.severity.toUpperCase()}]** ${i.msg}`));
  } else {
    lines.push(`- No static RLS/privilege issues flagged. Verify table/column \`GRANT\`s for \`anon\` and \`authenticated\`.`);
  }
  lines.push(``);

  // 3. Indexes & Schema Health
  const perfIssues = (schema.healthIssues || []).filter((i) => i.category !== "security");
  lines.push(`### 3. Performance, Indexes & Anti-Patterns`);
  if (perfIssues.length) {
    perfIssues.forEach((i) => lines.push(`- ${i.msg}${i.fixSql ? ` (\`${i.fixSql.replace(/\n/g, " ")}\`)` : ""}`));
  } else {
    lines.push(`- All foreign keys are indexed and no schema anti-patterns were detected.`);
  }
  lines.push(``);

  // 4. Application Compatibility & database.types.ts
  lines.push(`### 4. Application & TypeScript Compatibility`);
  if (tsDrift && !tsDrift.error) {
    if (tsDrift.isDrifted) {
      lines.push(`- ⚠️ **\`database.types.ts\` is out of sync (${tsDrift.totalDrifts} drift item(s)).**`);
      lines.push(`- Run: \`npx supabase gen types typescript --local > database.types.ts\``);
    } else {
      lines.push(`- ✅ \`database.types.ts\` matches this schema.`);
    }
  } else {
    lines.push(`- [ ] Regenerate \`database.types.ts\` / ORM models if any table, column, or relationship changed.`);
  }
  lines.push(``);

  // 5. Migration Lock Hazards & Trust Status
  lines.push(`### 5. Migration Lock Hazards & Verification Status`);
  const risks = diff?.migrationRisks || [];
  if (risks.length) {
    risks.forEach((r) => lines.push(`- ⚠️ ${r.msg}`));
  } else {
    lines.push(`- No high-risk lock hazards detected statically.`);
  }
  if (diff?.verificationStatus?.length) {
    lines.push(``, `**Verification Status:** ${diff.verificationStatus.map((s) => `\`${s.label}\``).join(" · ")}`);
  }
  lines.push(``);

  // 6. Rollback Strategy
  lines.push(`### 6. Rollback Notes`);
  lines.push(...generateRollbackHints(diff));

  return lines.join("\n") + "\n";
}

module.exports = { generatePrReviewMarkdown };