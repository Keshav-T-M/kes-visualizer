#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const { parseKesContent, computeSchemaDiff } = require("../src/core/parser");
const { compareSchemaWithTsTypes } = require("../src/core/drift");
const { generatePrReviewMarkdown } = require("../src/core/prReview");
const { verifyMigrationInSandbox } = require("../src/core/sandbox");
const { compareEnvironmentSnapshots } = require("../src/core/envCompare");

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(a);
    }
  }
  return { command: positionals[0] || "help", args: positionals.slice(1), flags };
}

function readSchema(filePath) {
  const resolved = path.resolve(String(filePath || ""));
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8");
  const isKes = path.extname(resolved).toLowerCase() === ".kes";
  const schema = parseKesContent(raw, path.basename(resolved), {
    allowAutoDetect: !isKes,
    sourceMode: isKes ? "native" : "existing"
  });
  return { resolved, raw, isKes, schema };
}

function printHelp() {
  return [
    "KES Schema Visualizer — CI/CD CLI (v1.0.0)",
    "",
    "Commands:",
    "  kes lint <file> [--min-health 80] [--fail-on-warn] [--json]",
    "  kes check-types <schemaFile> <database.types.ts> [--json]",
    "  kes pr-review <file> [--base HEAD] [--types database.types.ts] [--out review.md]",
    "  kes verify-migration <baseFile> <migration.sql> [--mode static|psql] [--url <localPgUrl>] [--json]",
    "  kes compare-envs <sourceFile> <targetFile> [--src-name Dev] [--dst-name Prod] [--json]"
  ].join("\n");
}

async function runCli(argv = process.argv.slice(2)) {
  const { command, args, flags } = parseArgs(argv);
  const asJson = Boolean(flags.json);

  if (command === "help" || command === "--help" || command === "-h") {
    return { exitCode: 0, output: printHelp() };
  }

  // 1. kes lint
  if (command === "lint") {
    if (!args[0]) return { exitCode: 2, output: "Usage: kes lint <file> [--min-health 80] [--fail-on-warn] [--json]" };
    const { resolved, schema } = readSchema(args[0]);
    if (schema.error) {
      return {
        exitCode: 1,
        output: asJson ? JSON.stringify({ ok: false, file: resolved, error: schema.error }, null, 2) : `FAIL ${path.basename(resolved)}: ${schema.error}`
      };
    }

    const minHealth = flags["min-health"] !== undefined ? Number(flags["min-health"]) : 80;
    const failOnWarn = Boolean(flags["fail-on-warn"]);
    const errors = (schema.healthIssues || []).filter((i) => i.severity === "error");
    const warns = (schema.healthIssues || []).filter((i) => i.severity === "warn");

    const passed =
      errors.length === 0 &&
      schema.healthScore >= minHealth &&
      (!failOnWarn || warns.length === 0);

    if (asJson) {
      return {
        exitCode: passed ? 0 : 1,
        output: JSON.stringify(
          {
            ok: passed,
            file: resolved,
            dialect: schema.dialect,
            healthScore: schema.healthScore,
            minHealth,
            errorCount: errors.length,
            warnCount: warns.length,
            issues: schema.healthIssues
          },
          null,
          2
        )
      };
    }

    const lines = [
      `${passed ? "PASS" : "FAIL"} ${path.basename(resolved)} (${schema.dialectLabel}) — Health: ${schema.healthScore}/100 (min: ${minHealth})`
    ];
    schema.healthIssues.forEach((i) => lines.push(`  [${i.severity.toUpperCase()}] ${i.msg}`));
    return { exitCode: passed ? 0 : 1, output: lines.join("\n") };
  }

  // 2. kes check-types
  if (command === "check-types") {
    if (!args[0] || !args[1]) {
      return { exitCode: 2, output: "Usage: kes check-types <schemaFile> <database.types.ts> [--json]" };
    }
    const { schema } = readSchema(args[0]);
    if (schema.error) return { exitCode: 1, output: `Schema error: ${schema.error}` };
    const tsPath = path.resolve(args[1]);
    if (!fs.existsSync(tsPath)) return { exitCode: 2, output: `Types file not found: ${tsPath}` };

    const drift = compareSchemaWithTsTypes(schema, fs.readFileSync(tsPath, "utf8"));
    if (drift.error) return { exitCode: 1, output: `Types error: ${drift.error}` };

    const passed = !drift.isDrifted;
    if (asJson) return { exitCode: passed ? 0 : 1, output: JSON.stringify(drift, null, 2) };

    const lines = [
      `${passed ? "PASS" : "FAIL"} TypeScript Drift Check — ${drift.totalDrifts} drift issue(s)`
    ];
    drift.missingInTypes.forEach((t) => lines.push(`  [MISSING TABLE] ${t}`));
    drift.extraInTypes.forEach((t) => lines.push(`  [STALE TABLE]   ${t}`));
    drift.columnDrifts.forEach((d) => lines.push(`  [COLUMN DRIFT]  ${d.detail}`));
    drift.relationshipDrifts.forEach((d) => lines.push(`  [REL DRIFT]     ${d.detail}`));
    return { exitCode: passed ? 0 : 1, output: lines.join("\n") };
  }

  // 3. kes pr-review
  if (command === "pr-review") {
    if (!args[0]) return { exitCode: 2, output: "Usage: kes pr-review <file> [--base HEAD] [--types database.types.ts] [--out review.md]" };
    const { resolved, isKes, schema } = readSchema(args[0]);
    if (schema.error) return { exitCode: 1, output: `Schema error: ${schema.error}` };

    const baseRef = typeof flags.base === "string" ? flags.base : "HEAD";
    let diff = null;
    let gitNote = "";
    try {
      const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: path.dirname(resolved), encoding: "utf8" }).trim();
      const relPath = path.relative(repoRoot, resolved).replace(/\\/g, "/");
      const prevRaw = execFileSync("git", ["show", `${baseRef}:${relPath}`], { cwd: repoRoot, encoding: "utf8" });
      const oldSchema = parseKesContent(prevRaw, path.basename(resolved), { allowAutoDetect: !isKes });
      if (!oldSchema.error) diff = computeSchemaDiff(oldSchema, schema);
    } catch {
      gitNote = `_No Git baseline found at \`${baseRef}\` — reviewing current schema snapshot._`;
    }

    let tsDrift = null;
    if (typeof flags.types === "string" && fs.existsSync(path.resolve(flags.types))) {
      tsDrift = compareSchemaWithTsTypes(schema, fs.readFileSync(path.resolve(flags.types), "utf8"));
    }

    const md = generatePrReviewMarkdown({ schema, diff, tsDrift, gitNote });
    if (typeof flags.out === "string") {
      fs.writeFileSync(path.resolve(flags.out), md, "utf8");
    }
    return { exitCode: 0, output: md };
  }

  // 4. kes verify-migration
  if (command === "verify-migration") {
    if (!args[0] || !args[1]) {
      return { exitCode: 2, output: "Usage: kes verify-migration <baseFile> <migration.sql> [--mode static|psql] [--url <localPgUrl>] [--json]" };
    }
    const { resolved, raw, isKes } = readSchema(args[0]);
    const migPath = path.resolve(args[1]);
    if (!fs.existsSync(migPath)) return { exitCode: 2, output: `Migration file not found: ${migPath}` };

    const report = await verifyMigrationInSandbox({
      baseSql: raw,
      migrationSql: fs.readFileSync(migPath, "utf8"),
      fileName: path.basename(resolved),
      allowAutoDetect: !isKes,
      mode: typeof flags.mode === "string" ? flags.mode : "static",
      connectionUrl: typeof flags.url === "string" ? flags.url : ""
    });

    if (report.error) return { exitCode: 1, output: `Verification error: ${report.error}` };
    if (asJson) return { exitCode: report.passed ? 0 : 1, output: JSON.stringify(report, null, 2) };

    const lines = [`${report.passed ? "PASS" : "FAIL"} Migration Verification (${report.mode})`];
    report.checks.forEach((c) => lines.push(`  [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`));
    return { exitCode: report.passed ? 0 : 1, output: lines.join("\n") };
  }

  // 5. kes compare-envs
  if (command === "compare-envs") {
    if (!args[0] || !args[1]) {
      return { exitCode: 2, output: "Usage: kes compare-envs <sourceFile> <targetFile> [--src-name Dev] [--dst-name Prod] [--json]" };
    }
    const src = readSchema(args[0]);
    const dst = readSchema(args[1]);
    const report = compareEnvironmentSnapshots(
      { name: typeof flags["src-name"] === "string" ? flags["src-name"] : "Development", schema: src.schema },
      { name: typeof flags["dst-name"] === "string" ? flags["dst-name"] : "Production", schema: dst.schema }
    );
    if (report.error) return { exitCode: 1, output: report.error };
    const exitCode = report.isDrifted ? 1 : 0;
    return { exitCode, output: asJson ? JSON.stringify(report, null, 2) : report.reconciliationMarkdown };
  }

  return { exitCode: 2, output: `Unknown command '${command}'.\n\n${printHelp()}` };
}

if (require.main === module) {
  runCli()
    .then(({ exitCode, output }) => {
      if (output) console.log(output);
      process.exit(exitCode);
    })
    .catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { runCli };