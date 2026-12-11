function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildMermaidBlock(schema) {
  const lines = ["erDiagram"];
  (schema.tables || []).forEach((t) => {
    const safeName = t.id.replace(/[^A-Za-z0-9_]/g, "_");
    lines.push(`    ${safeName} {`);
    t.columns.forEach((c) => {
      const safeType = c.type.replace(/\s+/g, "_").replace(/[(),]/g, "");
      const keys = [c.pk ? "PK" : "", c.fk ? "FK" : "", c.unique ? "UK" : ""].filter(Boolean).join(",");
      lines.push(`        ${safeType} ${c.name}${keys ? " " + keys : ""}`);
    });
    lines.push("    }");
  });
  (schema.relations || []).forEach((r) => {
    if (r.broken) return;
    const a = r.toId.replace(/[^A-Za-z0-9_]/g, "_");
    const b = r.fromId.replace(/[^A-Za-z0-9_]/g, "_");
    const sym = r.cardinality === "1:1" ? "||--||" : "||--o{";
    lines.push(`    ${a} ${sym} ${b} : "${r.fromCol}"`);
  });
  return lines.join("\n");
}

function generateMarkdownDocs(schema) {
  const sm = schema.securityModel || {};
  const lines = [
    `# Database Data Dictionary — \`${schema.file}\``,
    ``,
    `- **Dialect:** ${schema.dialectLabel}`,
    `- **Schemas:** ${(schema.schemas || []).join(", ")}`,
    `- **Tables & Views:** ${schema.tables.length} | **Relationships:** ${schema.relations.length} | **Health Score:** ${schema.healthScore}/100`,
    ``,
    `## Entity-Relationship Diagram`,
    ``,
    "```mermaid",
    buildMermaidBlock(schema),
    "```",
    ``
  ];

  if (schema.enums?.length) {
    lines.push(`## Enums`, ``);
    schema.enums.forEach((e) => {
      lines.push(`- **\`${e.name}\`**: ${e.values.map((v) => `\`${v}\``).join(", ")}`);
    });
    lines.push(``);
  }

  lines.push(`## Tables & Views`, ``);

  for (const tbl of schema.tables || []) {
    const badges = [
      tbl.isView ? "`VIEW`" : "`TABLE`",
      tbl.rlsEnabled ? `\`RLS ON (${tbl.policyCount} policies)\`` : "`RLS OFF`"
    ].join(" ");
    lines.push(`### \`${tbl.id}\` ${badges}`);
    if (tbl.comment) lines.push(``, `> ${tbl.comment}`);
    lines.push(``);

    lines.push(`| Column | Type | Constraints | Default | Check | Description |`);
    lines.push(`| :--- | :--- | :--- | :--- | :--- | :--- |`);
    for (const c of tbl.columns) {
      const cons = [
        c.pk ? "PK" : "",
        c.fk ? "FK" : "",
        c.unique && !c.pk ? "UNIQUE" : "",
        c.notNull ? "NOT NULL" : "NULL",
        c.indexed && !c.pk && !c.unique ? "INDEXED" : ""
      ].filter(Boolean).join(", ");
      lines.push(
        `| \`${c.name}\` | \`${c.type}\` | ${cons} | ${c.defaultVal ? `\`${c.defaultVal}\`` : "—"} | ${c.checkExpr ? `\`${c.checkExpr}\`` : "—"} | ${c.comment || "—"} |`
      );
    }

    const tblRels = (schema.relations || []).filter((r) => !r.broken && r.fromId === tbl.id);
    if (tblRels.length) {
      lines.push(``, `**Foreign Keys:**`);
      tblRels.forEach((r) => {
        lines.push(`- \`${r.fromCol}\` → \`${r.toId}.${r.toCol}\` (${r.cardinality}${r.onDelete ? `, ${r.onDelete}` : ""})`);
      });
    }

    const tblIdxs = (schema.indexes || []).filter(
      (i) => i.tableKey === tbl.id.toLowerCase() || i.tableKey === tbl.name.toLowerCase()
    );
    if (tblIdxs.length) {
      lines.push(``, `**Indexes:**`);
      tblIdxs.forEach((i) => {
        lines.push(`- \`${i.name}\` (${i.unique ? "UNIQUE " : ""}${i.method.toUpperCase()}): \`(${i.columns.join(", ")})\``);
      });
    }

    const tblPols = (sm.policies || []).filter(
      (p) => p.tableKey === tbl.id.toLowerCase() || p.tableKey === tbl.name.toLowerCase()
    );
    if (tblPols.length) {
      lines.push(``, `**RLS Policies:**`);
      tblPols.forEach((p) => {
        lines.push(
          `- **${p.name}** (${p.mode} · \`FOR ${p.command}\` · \`TO ${p.roles.join(", ")}\`)` +
            `${p.usingExpr ? ` — \`USING (${p.usingExpr})\`` : ""}` +
            `${p.withCheckExpr ? ` — \`WITH CHECK (${p.withCheckExpr})\`` : ""}`
        );
      });
    }

    const tblTrigs = (schema.triggers || []).filter(
      (tr) => tr.tableKey === tbl.id.toLowerCase() || tr.tableKey === tbl.name.toLowerCase()
    );
    if (tblTrigs.length) {
      lines.push(``, `**Triggers:**`);
      tblTrigs.forEach((tr) => {
        lines.push(`- \`${tr.name}\`: **${tr.timing} ${tr.events.join(" OR ")}** → \`${tr.functionName}()\``);
      });
    }

    lines.push(``);
  }

  return lines.join("\n").trim() + "\n";
}

function generateHtmlDataDictionary(schema) {
  const sm = schema.securityModel || {};
  const navLinks = (schema.tables || [])
    .map((t) => `<a class="nav-item" href="#tbl-${escHtml(t.id)}" data-search="${escHtml(t.id.toLowerCase())}">${escHtml(t.id)}</a>`)
    .join("");

  const sections = (schema.tables || [])
    .map((tbl) => {
      const searchCorpus = [
        tbl.id,
        tbl.comment || "",
        ...tbl.columns.map((c) => `${c.name} ${c.type} ${c.comment || ""} ${c.defaultVal || ""} ${c.checkExpr || ""}`)
      ].join(" ").toLowerCase();

      const rows = tbl.columns
        .map((c) => {
          const badges = [
            c.pk ? '<span class="tag pk">PK</span>' : "",
            c.fk ? '<span class="tag fk">FK</span>' : "",
            c.unique && !c.pk ? '<span class="tag uq">UQ</span>' : "",
            c.notNull ? '<span class="tag nn">NN</span>' : ""
          ].join("");
          return `<tr>
            <td><strong>${escHtml(c.name)}</strong> ${badges}</td>
            <td><code>${escHtml(c.type)}</code></td>
            <td>${c.defaultVal ? `<code>${escHtml(c.defaultVal)}</code>` : "—"}</td>
            <td>${c.checkExpr ? `<code>${escHtml(c.checkExpr)}</code>` : "—"}</td>
            <td>${escHtml(c.comment || "—")}</td>
          </tr>`;
        })
        .join("");

      const tblPols = (sm.policies || []).filter(
        (p) => p.tableKey === tbl.id.toLowerCase() || p.tableKey === tbl.name.toLowerCase()
      );
      const polHtml = tblPols.length
        ? `<div class="meta-block"><strong>RLS Policies:</strong><ul>${tblPols
            .map((p) => `<li><code>${escHtml(p.name)}</code> (${escHtml(p.mode)} · FOR ${escHtml(p.command)} · TO ${escHtml(p.roles.join(", "))}) ${p.usingExpr ? `USING (${escHtml(p.usingExpr)})` : ""}</li>`)
            .join("")}</ul></div>`
        : "";

      const tblTrigs = (schema.triggers || []).filter(
        (tr) => tr.tableKey === tbl.id.toLowerCase() || tr.tableKey === tbl.name.toLowerCase()
      );
      const trigHtml = tblTrigs.length
        ? `<div class="meta-block"><strong>Triggers:</strong><ul>${tblTrigs
            .map((tr) => `<li><code>${escHtml(tr.name)}</code> — ${escHtml(tr.timing)} ${escHtml(tr.events.join(" OR "))} → <code>${escHtml(tr.functionName)}()</code></li>`)
            .join("")}</ul></div>`
        : "";

      return `
      <section class="card" id="tbl-${escHtml(tbl.id)}" data-corpus="${escHtml(searchCorpus)}">
        <div class="card-head">
          <h2>${escHtml(tbl.id)}</h2>
          <div>
            <span class="pill">${tbl.isView ? "VIEW" : "TABLE"}</span>
            <span class="pill ${tbl.rlsEnabled ? "ok" : "warn"}">${tbl.rlsEnabled ? `RLS ON (${tbl.policyCount})` : "RLS OFF"}</span>
          </div>
        </div>
        ${tbl.comment ? `<p class="desc">${escHtml(tbl.comment)}</p>` : ""}
        <table>
          <thead><tr><th>Column</th><th>Type</th><th>Default</th><th>Check</th><th>Description</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${polHtml}
        ${trigHtml}
      </section>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>KES Data Dictionary — ${escHtml(schema.file)}</title>
<style>
  * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  body { margin: 0; display: flex; min-height: 100vh; background: #0f172a; color: #e2e8f0; }
  aside { width: 250px; background: #1e293b; border-right: 1px solid #334155; padding: 16px; position: sticky; top: 0; height: 100vh; overflow-y: auto; }
  aside h1 { font-size: 15px; margin: 0 0 10px; color: #38bdf8; }
  #q { width: 100%; padding: 7px 10px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 12px; }
  .nav-item { display: block; padding: 5px 8px; border-radius: 5px; color: #cbd5e1; text-decoration: none; font-size: 12.5px; }
  .nav-item:hover { background: #334155; color: #fff; }
  main { flex: 1; padding: 24px 32px; max-width: 1100px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; margin-bottom: 18px; }
  .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .card-head h2 { margin: 0; font-size: 17px; color: #38bdf8; }
  .desc { margin: 0 0 12px; color: #cbd5e1; font-size: 13px; }
  .pill { font-size: 10.5px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: #334155; margin-left: 6px; }
  .pill.ok { background: #14532d; color: #86efac; }
  .pill.warn { background: #451a03; color: #fde68a; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 7px 9px; border-top: 1px solid #334155; }
  th { color: #94a3b8; font-size: 11px; text-transform: uppercase; }
  code { background: #0f172a; padding: 1px 5px; border-radius: 4px; font-size: 11.5px; color: #93c5fd; }
  .tag { font-size: 9px; font-weight: 800; padding: 1px 4px; border-radius: 3px; margin-left: 3px; }
  .pk { background: #eab308; color: #0f172a; }
  .fk { background: #22c55e; color: #0f172a; }
  .uq { background: #a855f7; color: #fff; }
  .nn { background: #475569; color: #f8fafc; }
  .meta-block { margin-top: 10px; font-size: 12px; color: #cbd5e1; }
  .meta-block ul { margin: 4px 0 0 18px; padding: 0; }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <aside>
    <h1>.kes Data Dictionary</h1>
    <div style="font-size:11.5px;color:#94a3b8;margin-bottom:10px">${escHtml(schema.file)} · ${escHtml(schema.dialectLabel)}</div>
    <input id="q" type="search" placeholder="Filter tables, columns, notes..." />
    <nav>${navLinks}</nav>
  </aside>
  <main>
    ${sections}
  </main>
  <script>
    const q = document.getElementById("q");
    const cards = Array.from(document.querySelectorAll(".card"));
    const navs = Array.from(document.querySelectorAll(".nav-item"));
    q.addEventListener("input", () => {
      const term = q.value.trim().toLowerCase();
      cards.forEach((c, i) => {
        const match = !term || c.dataset.corpus.includes(term);
        c.classList.toggle("hidden", !match);
        if (navs[i]) navs[i].classList.toggle("hidden", !match);
      });
    });
  </script>
</body>
</html>`;
}

module.exports = { generateMarkdownDocs, generateHtmlDataDictionary };