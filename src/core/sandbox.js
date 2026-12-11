const { execFile } = require("child_process");
const { parseKesContent, computeSchemaDiff, appendSnippetBeforeLayout, insertColumnIntoKes } = require("./parser");
const { deleteTableFromSource, deleteColumnFromSource } = require("./editorOps");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function splitStatements(sql) {
  const out = [];
  let buf = "", inSingle = false, inDouble = false, dollarTag = null, depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (!inSingle && !inDouble && ch === "$") {
      const m = sql.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        const tag = m[0];
        if (dollarTag === null) dollarTag = tag;
        else if (dollarTag === tag) dollarTag = null;
        buf += tag;
        i += tag.length - 1;
        continue;
      }
    }
    if (dollarTag !== null) { buf += ch; continue; }
    if (!inDouble && ch === "'" && sql[i - 1] !== "\\") inSingle = !inSingle;
    else if (!inSingle && ch === '"' && sql[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === ";" && depth === 0) {
        if (buf.trim()) out.push(buf.trim());
        buf = "";
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function stripLineComments(sql) {
  return String(sql || "").replace(/--.*$/gm, "").trim();
}

function assertLocalSandboxUrl(connectionUrl) {
  let parsed;
  try {
    parsed = new URL(connectionUrl);
  } catch {
    throw new Error("Invalid PostgreSQL connection URL.");
  }
  const host = (parsed.hostname || "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `SAFETY BLOCK: Sandbox execution refuses non-local host '${host}'. Only localhost / 127.0.0.1 or ephemeral Docker containers are permitted.`
    );
  }
}

function applyMigrationStatically(baseSql, migrationSql, dialect) {
  let simulatedSql = String(baseSql || "");
  const cleanMig = stripLineComments(migrationSql);
  const stmts = splitStatements(cleanMig);
  const rollbackLines = [];
  const irreversibleOps = [];
  const lockWarnings = [];

  for (const stmt of stmts) {
    if (!stmt || /^(?:BEGIN|COMMIT|START\s+TRANSACTION|SET)\b/i.test(stmt)) continue;

    // 1. DROP TABLE
    const dropTbl = stmt.match(/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^\s;]+)/i);
    if (dropTbl) {
      const target = dropTbl[1].replace(/^["`[]|["`\]]$/g, "");
      irreversibleOps.push(`DROP TABLE ${target} (data loss — requires backup to restore)`);
      try {
        simulatedSql = deleteTableFromSource(simulatedSql, dialect, target);
      } catch {
        // Ignore if table didn't exist in base
      }
      continue;
    }

    // 2. ALTER TABLE ... ADD COLUMN
    const addCol = stmt.match(/^ALTER\s+TABLE\s+(?:ONLY\s+)?([^\s]+)\s+ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i);
    if (addCol && !/^(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK)\b/i.test(addCol[2].trim())) {
      const tbl = addCol[1].replace(/^["`[]|["`\]]$/g, "");
      const colDef = addCol[2].trim();
      const colName = colDef.split(/\s+/)[0].replace(/^["`[]|["`\]]$/g, "");
      simulatedSql = insertColumnIntoKes(simulatedSql, dialect, tbl, colDef);
      rollbackLines.push(`ALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${colName};`);
      if (/\bNOT\s+NULL\b/i.test(colDef) && !/\bDEFAULT\b/i.test(colDef)) {
        lockWarnings.push(`Adding NOT NULL column '${tbl}.${colName}' without DEFAULT fails on non-empty tables.`);
      }
      continue;
    }

    // 3. ALTER TABLE ... DROP COLUMN
    const dropCol = stmt.match(/^ALTER\s+TABLE\s+(?:ONLY\s+)?([^\s]+)\s+DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([^\s;]+)/i);
    if (dropCol) {
      const tbl = dropCol[1].replace(/^["`[]|["`\]]$/g, "");
      const col = dropCol[2].replace(/^["`[]|["`\]]$/g, "");
      irreversibleOps.push(`DROP COLUMN ${tbl}.${col} (data loss — cannot be undone without backup)`);
      try {
        simulatedSql = deleteColumnFromSource(simulatedSql, dialect, tbl, col);
      } catch {
        // Leave unchanged if column wasn't found
      }
      continue;
    }

    // 4. ALTER TABLE ... ALTER COLUMN ... TYPE / SET NOT NULL
    const alterColType = stmt.match(/^ALTER\s+TABLE\s+(?:ONLY\s+)?([^\s]+)\s+ALTER\s+COLUMN\s+([^\s]+)\s+(?:SET\s+DATA\s+)?TYPE\s+([^\s;]+)/i);
    if (alterColType) {
      lockWarnings.push(`ALTER COLUMN TYPE on '${alterColType[1]}.${alterColType[2]}' acquires ACCESS EXCLUSIVE table rewrite lock.`);
      irreversibleOps.push(`Type change on ${alterColType[1]}.${alterColType[2]} -> ${alterColType[3]} (verify precision/truncation on rollback)`);
      continue;
    }

    // 5. CREATE INDEX (non-concurrent warning on Postgres)
    const idxMatch = stmt.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([^\s]+)/i);
    if (idxMatch) {
      if (dialect === "postgres" && !idxMatch[1]) {
        lockWarnings.push(`Index '${idxMatch[2]}' created without CONCURRENTLY (blocks writes during index build).`);
      }
      rollbackLines.push(`DROP INDEX IF EXISTS ${idxMatch[2]};`);
      simulatedSql = appendSnippetBeforeLayout(simulatedSql, stmt + ";");
      continue;
    }

    // 6. CREATE TABLE
    const createTbl = stmt.match(/^CREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i);
    if (createTbl) {
      rollbackLines.push(`DROP TABLE IF EXISTS ${createTbl[1]};`);
      simulatedSql = appendSnippetBeforeLayout(simulatedSql, stmt + ";");
      continue;
    }

    // 7. CREATE POLICY / ENABLE RLS / ADD CONSTRAINT / VIEW / TRIGGER / FUNCTION / TYPE
    const addCon = stmt.match(/^ALTER\s+TABLE\s+(?:ONLY\s+)?([^\s]+)\s+ADD\s+CONSTRAINT\s+([^\s]+)/i);
    if (addCon) {
      rollbackLines.push(`ALTER TABLE ${addCon[1]} DROP CONSTRAINT IF EXISTS ${addCon[2]};`);
    }
    const rlsOn = stmt.match(/^ALTER\s+TABLE\s+(?:ONLY\s+)?([^\s]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    if (rlsOn) {
      rollbackLines.push(`ALTER TABLE ${rlsOn[1]} DISABLE ROW LEVEL SECURITY;`);
    }

    simulatedSql = appendSnippetBeforeLayout(simulatedSql, stmt + ";");
  }

  return {
    simulatedSql,
    statementCount: stmts.length,
    rollbackSql: rollbackLines.length ? rollbackLines.reverse().join("\n") : "-- No automatic rollback statements generated.",
    irreversibleOps,
    lockWarnings
  };
}

function runCommandWithStdin(cmd, args, stdinText, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ""),
        stderr: String(stderr || (err ? err.message : ""))
      });
    });
    if (child.stdin) {
      child.stdin.write(stdinText || "");
      child.stdin.end();
    }
  });
}

async function runLivePsqlSandbox(connectionUrl, baseSql, migrationSql, sampleDataSql = "") {
  assertLocalSandboxUrl(connectionUrl);
  const schemaName = `kes_sandbox_${Date.now()}`;
  const cleanBase = String(baseSql || "").replace(/^(?:--|\/\/|#)\s*@kes-(?:dialect|layout):.*$/gm, "");
  const cleanMig = String(migrationSql || "");

  const script = [
    `\\set ON_ERROR_STOP on`,
    `CREATE SCHEMA ${schemaName};`,
    `SET search_path TO ${schemaName}, public;`,
    `BEGIN;`,
    cleanBase,
    sampleDataSql || "",
    cleanMig,
    `ROLLBACK;`,
    `DROP SCHEMA IF EXISTS ${schemaName} CASCADE;`
  ].join("\n\n");

  const res = await runCommandWithStdin("psql", [connectionUrl, "-v", "ON_ERROR_STOP=1"], script);
  return {
    engine: "psql",
    isolatedSchema: schemaName,
    applied: res.ok,
    stdout: res.stdout.slice(0, 2000),
    stderr: res.stderr.slice(0, 2000)
  };
}

async function verifyMigrationInSandbox(opts = {}) {
  const {
    baseSql = "",
    migrationSql = "",
    fileName = "schema.kes",
    allowAutoDetect = false,
    mode = "static", // "static" | "psql"
    connectionUrl = "",
    sampleDataSql = ""
  } = opts;

  if (!String(migrationSql || "").trim()) {
    return { error: "Provide migration SQL to verify." };
  }

  const baseSchema = parseKesContent(baseSql, fileName, { allowAutoDetect, bypassCache: true });
  if (baseSchema.error) {
    return { error: `Base schema invalid: ${baseSchema.error}` };
  }

  const sim = applyMigrationStatically(baseSql, migrationSql, baseSchema.dialect);
  const afterSchema = parseKesContent(sim.simulatedSql, fileName, { allowAutoDetect, bypassCache: true });

  const checks = [];
  let staticPassed = true;

  if (afterSchema.error) {
    staticPassed = false;
    checks.push({ name: "Post-migration DDL syntax & dialect compliance", status: "fail", detail: afterSchema.error });
  } else {
    checks.push({
      name: "Post-migration DDL syntax & dialect compliance",
      status: "pass",
      detail: `Parsed cleanly (${afterSchema.tables.length} tables, ${afterSchema.relations.length} links).`
    });

    const brokenFks = (afterSchema.relations || []).filter((r) => r.broken);
    if (brokenFks.length) {
      staticPassed = false;
      checks.push({
        name: "Referential integrity (Foreign Keys)",
        status: "fail",
        detail: `${brokenFks.length} broken FK(s): ${brokenFks.map((r) => `${r.fromId}.${r.fromCol} -> ${r.toId}.${r.toCol}`).join(", ")}`
      });
    } else {
      checks.push({ name: "Referential integrity (Foreign Keys)", status: "pass", detail: "All foreign key targets exist." });
    }

    const dupIndexes = (afterSchema.healthIssues || []).filter((i) => i.msg.includes("Redundant index"));
    checks.push({
      name: "Duplicate / redundant index check",
      status: dupIndexes.length ? "warn" : "pass",
      detail: dupIndexes.length ? dupIndexes.map((i) => i.msg).join(" | ") : "No redundant indexes introduced."
    });

    const healthDelta = afterSchema.healthScore - baseSchema.healthScore;
    checks.push({
      name: "Schema health score impact",
      status: healthDelta < 0 ? "warn" : "pass",
      detail: `${baseSchema.healthScore}% → ${afterSchema.healthScore}% (${healthDelta >= 0 ? "+" : ""}${healthDelta})`
    });
  }

  const diff = afterSchema.error ? null : computeSchemaDiff(baseSchema, afterSchema);
  const allLockRisks = [
    ...sim.lockWarnings,
    ...((diff?.migrationRisks || []).map((r) => r.msg))
  ];
  const uniqueRisks = Array.from(new Set(allLockRisks));

  checks.push({
    name: "Lock & destructive operation analysis",
    status: uniqueRisks.length ? "warn" : "pass",
    detail: uniqueRisks.length ? `${uniqueRisks.length} hazard(s) flagged.` : "No high-risk locks or destructive operations detected."
  });

  const rollbackFeasible = sim.irreversibleOps.length === 0;
  checks.push({
    name: "Rollback feasibility",
    status: rollbackFeasible ? "pass" : "warn",
    detail: rollbackFeasible
      ? "All statements appear structurally reversible."
      : `Contains ${sim.irreversibleOps.length} irreversible operation(s): ${sim.irreversibleOps.join("; ")}`
  });

  // Optional live local PostgreSQL sandbox execution
  let liveResult = null;
  if (mode === "psql") {
    try {
      if (!connectionUrl) throw new Error("Provide a local PostgreSQL URL (e.g. postgres://postgres:postgres@localhost:5432/postgres).");
      liveResult = await runLivePsqlSandbox(connectionUrl, baseSql, migrationSql, sampleDataSql);
      checks.push({
        name: "Live isolated schema execution (psql)",
        status: liveResult.applied ? "pass" : "fail",
        detail: liveResult.applied
          ? `Applied & rolled back cleanly inside temporary schema '${liveResult.isolatedSchema}'.`
          : `psql execution failed: ${liveResult.stderr.split("\n")[0]}`
      });
    } catch (err) {
      liveResult = { engine: "psql", applied: false, stderr: err.message };
      checks.push({ name: "Live isolated schema execution (psql)", status: "fail", detail: err.message });
    }
  }

  const verificationStatus = [
    { id: "generated", label: "Migration analyzed", state: "info" },
    { id: "static", label: staticPassed ? "Static validation passed" : "Static validation failed", state: staticPassed ? "pass" : "fail" },
    {
      id: "sandbox",
      label: liveResult
        ? liveResult.applied
          ? "Applied in isolated test DB"
          : "Test DB execution failed"
        : "Applied in test DB: Not run (Static mode)",
      state: liveResult ? (liveResult.applied ? "pass" : "fail") : "unverified"
    },
    {
      id: "integrity",
      label: liveResult && liveResult.applied && sampleDataSql ? "Sample data integrity passed" : "Data integrity checks: Static only",
      state: liveResult && liveResult.applied && sampleDataSql ? "pass" : "unverified"
    },
    { id: "prod", label: "Production compatibility not verified", state: "warn" }
  ];

  const overallPassed = staticPassed && (!liveResult || liveResult.applied);

  return {
    passed: overallPassed,
    mode,
    statementCount: sim.statementCount,
    healthBefore: baseSchema.healthScore,
    healthAfter: afterSchema.error ? null : afterSchema.healthScore,
    checks,
    risks: uniqueRisks,
    rollbackFeasible,
    irreversibleOps: sim.irreversibleOps,
    rollbackSql: sim.rollbackSql,
    liveResult,
    verificationStatus
  };
}

module.exports = {
  assertLocalSandboxUrl,
  verifyMigrationInSandbox
};