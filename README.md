

# KES Schema Visualizer

**SQL-first database engineering workbench & ERD visualizer for VS Code, Cursor, and AI coding agents.**

Visualize, audit, diff, document, and safely evolve **PostgreSQL / Supabase, MySQL, MariaDB, SQLite, SQL Server (T-SQL), Oracle, DuckDB, ClickHouse, Prisma, Drizzle, and SQLAlchemy** schemas—locally, with zero database credentials required.

---

## Two Ways to Work (Zero Lock-In)

* **Existing Repo Mode (Mode B):** Right-click any `.sql`, `pg_dump`, `mysqldump`, `.prisma`, Drizzle `.ts`, SQLAlchemy `.py` file—or an entire `migrations/` folder—and select **KES: Open Current SQL / ORM in Visualizer** (or **Read-Only Diagram**). Layout positions save to a clean sidecar (`schema.sql.kes.json`) without modifying your source files.
* **Native `.kes` Mode (Mode A):** Standard SQL/ORM DDL starting with `-- @kes-dialect: postgres` and deterministic Git-friendly `-- @kes-layout: {...}` metadata, with full syntax highlighting, snippets, and two-way visual editing.

---

## Core Capabilities

### 1. Interactive ERD & Large-Schema Scale (500–1,000+ Tables)

* **Work Areas:** Create named sub-view tabs (*All*, *Auth*, *Billing*) stored inside layout metadata.
* **Collapsible Schema Boxes & Compact Mode:** Collapse schemas (`−`) to route cross-schema links cleanly, or switch between *All Columns*, *PK/FK Only*, and *Headers Only*.
* **Routing & Editing:** Toggle **Curved** vs. **90° Orthogonal** lines, resize cards, **Drag-to-Connect FKs** with direction & `ON DELETE` confirmation, visually rename/delete tables & columns, **Undo/Redo** (`Ctrl+Z`/`Ctrl+Y`), and auto-sync with your **VS Code Light/Dark theme**.
* **Fast Engine:** Content-hash parse cache + viewport virtualization (1,000 tables parse in ~130ms cold / <1ms cached).

### 2. Effective Permission Analyzer & Schema Health Auditor

* Right-click any table → **Analyze Effective Permissions** to trace `SCHEMA USAGE`, `GRANT`/`REVOKE`, column-level privileges, `ALTER DEFAULT PRIVILEGES`, role inheritance, `BYPASSRLS`, `PERMISSIVE` (`OR`) vs. `RESTRICTIVE` (`AND`) RLS policies, view `security_invoker`, and sensitive-column `UPDATE` privilege leaks—with 1-click remediation SQL.
* Flags missing PKs, unindexed FKs, redundant prefix indexes, UUID-as-TEXT, `JSON` vs. `JSONB`, mixed `snake_case`/`camelCase`, wide tables (40+ columns), `SECURITY DEFINER` functions missing `SET search_path`, and circular FK dependencies.

### 3. Application Drift, PR Reviews & Data Dictionary

* **TypeScript & ORM Drift:** Compare SQL against Supabase `database.types.ts` (or import `database.types.ts` directly into `.kes`) and diff SQL against Prisma/Drizzle/SQLAlchemy models.
* **PR Schema Review & Docs:** One-click GitHub PR-ready Markdown reviews, Markdown & searchable **Static HTML Data Dictionaries**, **Query Impact Analyzer**, and **Workspace Rename Scanner**.

### 4. Behavioral Modeling & Phased Migrations

* **Legacy FK Inference (`Infer`):** Detects no-FK legacy links as dashed purple virtual edges with 1-click `ALTER TABLE ADD CONSTRAINT` SQL.
* **Behavior Graph & Partitions:** Maps multi-hop PostgreSQL trigger → function → downstream table write chains (with recursive loop detection) and `RANGE`/`LIST`/`HASH` partitions + `INHERITS`.
* **Safe Daily Generators (`⚡ Queries`):** Zero-downtime phased `NOT NULL`, safe `ENUM` migrations, staged `NOT VALID`/`CONCURRENTLY` constraints with rollback SQL, keyset-paginated `SKIP LOCKED` backfills, verified Supabase/PostgREST nested queries, and **pgTAP / standalone SQL** test scripts.

### 5. Migration Sandbox, Multi-Env Compare, CLI & MCP Server

* **Sandbox & Envs:** Statically verify migrations (or run inside an isolated local `psql` temp schema—non-local hosts are blocked) and diff **Dev / Staging / Production** snapshots.
* **CI/CD CLI (`kes`):**
  ```bash
  npx kes lint schema.kes --min-health 80
  npx kes check-types schema.kes database.types.ts
  npx kes pr-review schema.kes --out review.md
  npx kes compare-envs dev.sql prod.sql
  ```

- **Local MCP Server (`kes-mcp`) for Claude Code, Cursor & Codex:**
  ```json
  {
    "mcpServers": {
      "kes-schema": {
        "command": "node",
        "args": ["/path/to/kes-visualizer/bin/kes-mcp.js"]
      }
    }
  }
  ```
