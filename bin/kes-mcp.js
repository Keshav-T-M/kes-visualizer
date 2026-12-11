#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { parseKesContent, computeSchemaDiff, appendSnippetBeforeLayout } = require("../src/core/parser");
const { upsertLayoutComment, readSidecarLayout, writeSidecarLayout } = require("../src/core/layout");
const { analyzeEffectivePermissions } = require("../src/core/security");
const { compareSchemaWithTsTypes } = require("../src/core/drift");
const { analyzeQueryImpact } = require("../src/core/impact");
const { verifyMigrationInSandbox } = require("../src/core/sandbox");
const { compareEnvironmentSnapshots } = require("../src/core/envCompare");

const SERVER_INFO = { name: "kes-schema-visualizer-mcp", version: "1.0.0" };
const PROTOCOL_VERSION = "2024-11-05";

const WRITE_TOOLS = new Set([
  "kes.propose_migration",
  "kes.verify_migration",
  "kes.update_layout",
  "kes.apply_patch"
]);

function sha256(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
}

function loadSchemaFile(filePath, opts = {}) {
  const resolved = path.resolve(String(filePath || ""));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Schema file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8");
  const isKes = path.extname(resolved).toLowerCase() === ".kes";
  const sidecarLayout = isKes ? null : readSidecarLayout(resolved);
  const schema = parseKesContent(raw, path.basename(resolved), {
    allowAutoDetect: !isKes,
    sourceMode: isKes ? "native" : "existing",
    sidecarLayout,
    bypassCache: Boolean(opts.bypassCache)
  });
  if (schema.error) throw new Error(schema.error);
  return { resolved, raw, hash: sha256(raw), isKes, schema };
}

function appendAuditEntry(auditPath, entry) {
  if (!auditPath) return;
  try {
    const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + "\n";
    fs.appendFileSync(auditPath, line, "utf8");
  } catch {
    // Do not crash MCP server if audit path is read-only
  }
}

function findDependencies(schema, tableId) {
  const tbl = (schema.tables || []).find(
    (t) => t.id.toLowerCase() === String(tableId || "").toLowerCase() || t.name.toLowerCase() === String(tableId || "").toLowerCase()
  );
  if (!tbl) throw new Error(`Table '${tableId}' not found.`);

  const directUpstream = [];
  const directDownstream = [];
  const rels = (schema.relations || []).filter((r) => !r.broken);

  rels.forEach((r) => {
    if (r.fromId === tbl.id) directUpstream.push({ table: r.toId, via: `${r.fromCol} -> ${r.toCol}`, onDelete: r.onDelete });
    if (r.toId === tbl.id) directDownstream.push({ table: r.fromId, via: `${r.fromCol} -> ${r.toCol}`, onDelete: r.onDelete });
  });

  // Recursive downstream cascade blast radius
  const cascadeAffected = new Set();
  const queue = [tbl.id];
  const visited = new Set([tbl.id]);
  while (queue.length) {
    const cur = queue.shift();
    rels.forEach((r) => {
      if (r.toId === cur && r.onDelete.includes("CASCADE") && !visited.has(r.fromId)) {
        visited.add(r.fromId);
        cascadeAffected.add(r.fromId);
        queue.push(r.fromId);
      }
    });
  }

  const behavior = schema.behaviorGraph?.tableGraphs?.[tbl.id] || null;
  return {
    table: tbl.id,
    directUpstream,
    directDownstream,
    cascadeDeleteBlastRadius: Array.from(cascadeAffected),
    triggerIndirectWrites: behavior ? behavior.indirectWrites : [],
    inferredLinks: (schema.inferredRelations || [])
      .filter((r) => r.fromId === tbl.id || r.toId === tbl.id)
      .map((r) => ({ from: `${r.fromId}.${r.fromCol}`, to: `${r.toId}.${r.toCol}`, confidence: r.confidence, note: "Inferred only (not a real FK constraint)" }))
  };
}

function buildToolCatalog(allowWrites) {
  const readOnly = [
    {
      name: "kes.get_schema",
      description: "Parse and retrieve structured schema metadata, tables, relations, enums, health score, and diagnostics from a .kes, .sql, Prisma, Drizzle, or SQLAlchemy file.",
      inputSchema: {
        type: "object",
        properties: { filePath: { type: "string", description: "Path to .kes, .sql, or ORM schema file" } },
        required: ["filePath"]
      }
    },
    {
      name: "kes.get_table",
      description: "Inspect a single table/view in detail: columns, defaults, CHECK rules, comments, indexes, RLS policies, and triggers.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          tableId: { type: "string", description: "Table name or schema.table identifier" }
        },
        required: ["filePath", "tableId"]
      }
    },
    {
      name: "kes.find_dependencies",
      description: "Find direct upstream/downstream foreign keys, recursive ON DELETE CASCADE blast radius, trigger indirect writes, and inferred legacy links.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          tableId: { type: "string" }
        },
        required: ["filePath", "tableId"]
      }
    },
    {
      name: "kes.analyze_permissions",
      description: "Evaluate effective PostgreSQL/Supabase authorization (schema USAGE, GRANT/REVOKE, column-level privileges, default privileges, role inheritance, RLS policies, BYPASSRLS).",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          tableId: { type: "string" },
          role: { type: "string", default: "authenticated" },
          operation: { type: "string", enum: ["SELECT", "INSERT", "UPDATE", "DELETE"], default: "SELECT" },
          assumeSupabaseDefaults: { type: "boolean", default: true }
        },
        required: ["filePath", "tableId"]
      }
    },
    {
      name: "kes.explain_rls",
      description: "Explain effective RLS + GRANT behavior across all 4 CRUD operations (SELECT, INSERT, UPDATE, DELETE) for a table and role.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          tableId: { type: "string" },
          role: { type: "string", default: "authenticated" },
          assumeSupabaseDefaults: { type: "boolean", default: true }
        },
        required: ["filePath", "tableId"]
      }
    },
    {
      name: "kes.analyze_query",
      description: "Statically analyze a SQL query against the schema to report read/write tables, touched columns, join paths, missing indexes, affected RLS policies, and write triggers.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          query: { type: "string" }
        },
        required: ["filePath", "query"]
      }
    },
    {
      name: "kes.check_types",
      description: "Compare a SQL/.kes schema against a Supabase database.types.ts file to detect missing tables/columns, type/nullability drift, and stale Relationships.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          typesFilePath: { type: "string" }
        },
        required: ["filePath", "typesFilePath"]
      }
    },
    {
      name: "kes.analyze_migration_risk",
      description: "Analyze proposed migration SQL (or compare two schema files) for lock hazards, data loss, broken FKs, redundant indexes, and rollback feasibility.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          migrationSql: { type: "string" },
          compareToFilePath: { type: "string", description: "Optional second schema file to diff instead of migrationSql" }
        },
        required: ["filePath"]
      }
    },
    {
      name: "kes.get_trigger_graph",
      description: "Retrieve PostgreSQL trigger & function behavioral dependency chains and recursive trigger warnings.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          tableId: { type: "string", description: "Optional specific table filter" }
        },
        required: ["filePath"]
      }
    },
    {
      name: "kes.compare_snapshots",
      description: "Compare two environment schema snapshots (e.g. Dev vs Prod) across tables, columns, FKs, indexes, triggers, RLS, policies, grants, and enums.",
      inputSchema: {
        type: "object",
        properties: {
          sourceFilePath: { type: "string" },
          targetFilePath: { type: "string" },
          sourceName: { type: "string", default: "Development" },
          targetName: { type: "string", default: "Production" }
        },
        required: ["sourceFilePath", "targetFilePath"]
      }
    }
  ];

  const writeTools = [
    {
      name: "kes.propose_migration",
      description: "[Gated] Propose and statically verify a migration against a schema file WITHOUT modifying disk. Returns a machine-readable verification report and source hash for apply_patch.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          migrationSql: { type: "string" }
        },
        required: ["filePath", "migrationSql"]
      }
    },
    {
      name: "kes.verify_migration",
      description: "[Gated] Run migration verification in static sandbox or isolated local PostgreSQL schema (blocks non-local hosts).",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          migrationSql: { type: "string" },
          mode: { type: "string", enum: ["static", "psql"], default: "static" },
          connectionUrl: { type: "string" },
          sampleDataSql: { type: "string" }
        },
        required: ["filePath", "migrationSql"]
      }
    },
    {
      name: "kes.update_layout",
      description: "[Gated] Safely update visual layout metadata (@kes-layout comment or .kes.json sidecar) without touching SQL source statements.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          layout: { type: "object" },
          expectedHash: { type: "string", description: "Optional SHA-256 hash from get_schema to prevent concurrent overwrite" }
        },
        required: ["filePath", "layout"]
      }
    },
    {
      name: "kes.apply_patch",
      description: "[Gated] Apply an approved SQL DDL patch to a .kes file after verifying dialect match, zero syntax/FK errors, and concurrency hash. Never touches live databases.",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          sqlPatch: { type: "string" },
          expectedDialect: { type: "string" },
          expectedHash: { type: "string", description: "SHA-256 fileHash returned by get_schema/propose_migration" }
        },
        required: ["filePath", "sqlPatch", "expectedHash"]
      }
    }
  ];

  return allowWrites ? [...readOnly, ...writeTools] : readOnly;
}

async function dispatchToolCall(name, args = {}, config = {}) {
  const allowWrites = Boolean(config.allowWrites);
  const auditPath = config.auditPath || null;

  if (WRITE_TOOLS.has(name) && !allowWrites) {
    appendAuditEntry(auditPath, { tool: name, status: "blocked_readonly", filePath: args.filePath || "" });
    throw new Error(
      `Tool '${name}' is disabled in read-only mode. Restart kes-mcp with '--allow-writes' to enable gated write & verification tools.`
    );
  }

  let result;

  if (name === "kes.get_schema") {
    const { resolved, hash, schema } = loadSchemaFile(args.filePath);
    result = {
      filePath: resolved,
      fileHash: hash,
      dialect: schema.dialect,
      dialectLabel: schema.dialectLabel,
      schemas: schema.schemas,
      healthScore: schema.healthScore,
      healthIssues: schema.healthIssues,
      parseMs: schema.parseMs,
      tables: schema.tables.map((t) => ({
        id: t.id,
        schema: t.schema,
        isView: t.isView,
        rlsEnabled: t.rlsEnabled,
        policyCount: t.policyCount,
        columnCount: t.columns.length,
        columns: t.columns.map((c) => `${c.name}:${c.type}${c.pk ? "[PK]" : ""}${c.fk ? "[FK]" : ""}${c.notNull ? "[NN]" : ""}`)
      })),
      relations: schema.relations,
      enums: schema.enums
    };
  } else if (name === "kes.get_table") {
    const { hash, schema } = loadSchemaFile(args.filePath);
    const key = String(args.tableId || "").toLowerCase();
    const tbl = schema.tables.find((t) => t.id.toLowerCase() === key || t.name.toLowerCase() === key);
    if (!tbl) throw new Error(`Table '${args.tableId}' not found.`);
    const tblKey = tbl.id.toLowerCase();
    result = {
      fileHash: hash,
      table: tbl,
      outgoingForeignKeys: schema.relations.filter((r) => r.fromId === tbl.id),
      incomingForeignKeys: schema.relations.filter((r) => r.toId === tbl.id),
      indexes: (schema.indexes || []).filter((i) => i.tableKey === tblKey || i.tableKey === tbl.name.toLowerCase()),
      policies: (schema.securityModel?.policies || []).filter((p) => p.tableKey === tblKey || p.tableKey === tbl.name.toLowerCase()),
      triggers: (schema.triggers || []).filter((tr) => tr.tableKey === tblKey || tr.tableKey === tbl.name.toLowerCase())
    };
  } else if (name === "kes.find_dependencies") {
    const { schema } = loadSchemaFile(args.filePath);
    result = findDependencies(schema, args.tableId);
  } else if (name === "kes.analyze_permissions") {
    const { schema } = loadSchemaFile(args.filePath);
    result = analyzeEffectivePermissions(schema, {
      tableId: args.tableId,
      role: args.role || "authenticated",
      operation: args.operation || "SELECT",
      assumeSupabaseDefaults: args.assumeSupabaseDefaults !== false
    });
  } else if (name === "kes.explain_rls") {
    const { schema } = loadSchemaFile(args.filePath);
    const role = args.role || "authenticated";
    const ops = ["SELECT", "INSERT", "UPDATE", "DELETE"];
    const matrix = {};
    for (const op of ops) {
      matrix[op] = analyzeEffectivePermissions(schema, {
        tableId: args.tableId,
        role,
        operation: op,
        assumeSupabaseDefaults: args.assumeSupabaseDefaults !== false
      });
    }
    result = { tableId: args.tableId, role, operations: matrix };
  } else if (name === "kes.analyze_query") {
    const { schema } = loadSchemaFile(args.filePath);
    result = analyzeQueryImpact(schema, args.query || "");
  } else if (name === "kes.check_types") {
    const { schema } = loadSchemaFile(args.filePath);
    const tsPath = path.resolve(String(args.typesFilePath || ""));
    if (!fs.existsSync(tsPath)) throw new Error(`TypeScript types file not found: ${tsPath}`);
    result = compareSchemaWithTsTypes(schema, fs.readFileSync(tsPath, "utf8"));
  } else if (name === "kes.analyze_migration_risk") {
    const loaded = loadSchemaFile(args.filePath);
    if (args.compareToFilePath) {
      const next = loadSchemaFile(args.compareToFilePath);
      result = computeSchemaDiff(loaded.schema, next.schema);
    } else {
      result = await verifyMigrationInSandbox({
        baseSql: loaded.raw,
        migrationSql: args.migrationSql || "",
        fileName: path.basename(loaded.resolved),
        allowAutoDetect: !loaded.isKes,
        mode: "static"
      });
    }
  } else if (name === "kes.get_trigger_graph") {
    const { schema } = loadSchemaFile(args.filePath);
    if (args.tableId) {
      result = {
        tableGraph: schema.behaviorGraph?.tableGraphs?.[args.tableId] || null,
        recursiveWarnings: schema.behaviorGraph?.recursiveWarnings || []
      };
    } else {
      result = schema.behaviorGraph || { tableGraphs: {}, tablesWithTriggers: [], recursiveWarnings: [] };
    }
  } else if (name === "kes.compare_snapshots") {
    const src = loadSchemaFile(args.sourceFilePath);
    const dst = loadSchemaFile(args.targetFilePath);
    result = compareEnvironmentSnapshots(
      { name: args.sourceName || "Development", schema: src.schema },
      { name: args.targetName || "Production", schema: dst.schema }
    );
  }
  // --- Gated Write / Verification Tools ---
  else if (name === "kes.propose_migration") {
    const loaded = loadSchemaFile(args.filePath, { bypassCache: true });
    const verification = await verifyMigrationInSandbox({
      baseSql: loaded.raw,
      migrationSql: args.migrationSql || "",
      fileName: path.basename(loaded.resolved),
      allowAutoDetect: !loaded.isKes,
      mode: "static"
    });
    result = {
      status: "proposed_not_applied",
      filePath: loaded.resolved,
      expectedHashForApply: loaded.hash,
      dialect: loaded.schema.dialect,
      verification
    };
  } else if (name === "kes.verify_migration") {
    const loaded = loadSchemaFile(args.filePath, { bypassCache: true });
    result = await verifyMigrationInSandbox({
      baseSql: loaded.raw,
      migrationSql: args.migrationSql || "",
      fileName: path.basename(loaded.resolved),
      allowAutoDetect: !loaded.isKes,
      mode: args.mode || "static",
      connectionUrl: args.connectionUrl || "",
      sampleDataSql: args.sampleDataSql || ""
    });
  } else if (name === "kes.update_layout") {
    const loaded = loadSchemaFile(args.filePath, { bypassCache: true });
    if (args.expectedHash && args.expectedHash !== loaded.hash) {
      throw new Error("Concurrent file modification detected (expectedHash mismatch). Re-read schema before saving layout.");
    }
    if (loaded.isKes) {
      const updated = upsertLayoutComment(loaded.raw, loaded.schema.dialect, args.layout || {});
      fs.writeFileSync(loaded.resolved, updated, "utf8");
      result = { updated: true, target: loaded.resolved, newHash: sha256(updated), sqlModified: false };
    } else {
      const sidecarPath = writeSidecarLayout(loaded.resolved, args.layout || {});
      result = { updated: true, target: sidecarPath, sqlModified: false };
    }
  } else if (name === "kes.apply_patch") {
    const loaded = loadSchemaFile(args.filePath, { bypassCache: true });
    if (!loaded.isKes) {
      throw new Error("Safety rule: kes.apply_patch only writes to native .kes files. Use kes.propose_migration for external SQL files.");
    }
    if (args.expectedDialect && args.expectedDialect.toLowerCase() !== loaded.schema.dialect) {
      throw new Error(`Dialect mismatch: expected '${args.expectedDialect}', but file is '${loaded.schema.dialect}'.`);
    }
    if (!args.expectedHash || args.expectedHash !== loaded.hash) {
      throw new Error("Concurrent file change detected (expectedHash mismatch). Call kes.get_schema or kes.propose_migration first.");
    }

    const candidate = appendSnippetBeforeLayout(loaded.raw, args.sqlPatch || "");
    const reParsed = parseKesContent(candidate, path.basename(loaded.resolved), { bypassCache: true });
    if (reParsed.error) {
      throw new Error(`Patch rejected — failed strict validation: ${reParsed.error}`);
    }
    const broken = (reParsed.relations || []).filter((r) => r.broken);
    if (broken.length) {
      throw new Error(`Patch rejected — introduces ${broken.length} broken FK(s): ${broken.map((b) => `${b.fromId}.${b.fromCol}`).join(", ")}`);
    }

    fs.writeFileSync(loaded.resolved, candidate, "utf8");
    result = {
      applied: true,
      filePath: loaded.resolved,
      previousHash: loaded.hash,
      newHash: sha256(candidate),
      verificationReport: {
        dialect: reParsed.dialect,
        tableCount: reParsed.tables.length,
        relationCount: reParsed.relations.length,
        healthScoreBefore: loaded.schema.healthScore,
        healthScoreAfter: reParsed.healthScore,
        remainingIssues: reParsed.healthIssues
      }
    };
  } else {
    throw new Error(`Unknown MCP tool: '${name}'`);
  }

  appendAuditEntry(auditPath, { tool: name, status: "ok", filePath: args.filePath || args.sourceFilePath || "" });
  return result;
}

async function handleJsonRpcMessage(msg, config = {}) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;

  // Notifications have no id and expect no response
  if (id === undefined || id === null) return null;

  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: buildToolCatalog(Boolean(config.allowWrites)) }
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const data = await dispatchToolCall(toolName, toolArgs, config);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: false
        }
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  } catch (err) {
    if (method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true
        }
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: err.message }
    };
  }
}

function startStdioServer(argv = process.argv.slice(2)) {
  const allowWrites = argv.includes("--allow-writes");
  const auditIdx = argv.indexOf("--audit-log");
  const auditPath = auditIdx !== -1 && argv[auditIdx + 1]
    ? path.resolve(argv[auditIdx + 1])
    : path.join(process.cwd(), ".kes-mcp-audit.jsonl");

  const config = { allowWrites, auditPath };
  let buffer = Buffer.alloc(0);
  let framingMode = "jsonl"; // switches automatically if Content-Length header seen

  const writeResponse = (obj) => {
    if (!obj) return;
    const json = JSON.stringify(obj);
    if (framingMode === "lsp") {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + "\n");
    }
  };

  async function processBuffer() {
    while (buffer.length > 0) {
      const textStart = buffer.slice(0, 32).toString("utf8");

      if (/^Content-Length:/i.test(textStart)) {
        framingMode = "lsp";
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const header = buffer.slice(0, sepIdx).toString("utf8");
        const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) { buffer = buffer.slice(sepIdx + 4); continue; }
        const contentLen = parseInt(lenMatch[1], 10);
        const totalLen = sepIdx + 4 + contentLen;
        if (buffer.length < totalLen) return;

        const body = buffer.slice(sepIdx + 4, totalLen).toString("utf8");
        buffer = buffer.slice(totalLen);
        try {
          const resp = await handleJsonRpcMessage(JSON.parse(body), config);
          writeResponse(resp);
        } catch (err) {
          writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } });
        }
      } else {
        const nlIdx = buffer.indexOf("\n");
        if (nlIdx === -1) return;
        const line = buffer.slice(0, nlIdx).toString("utf8").trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        try {
          const resp = await handleJsonRpcMessage(JSON.parse(line), config);
          writeResponse(resp);
        } catch (err) {
          writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } });
        }
      }
    }
  }

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = {
  buildToolCatalog,
  dispatchToolCall,
  handleJsonRpcMessage
};