# Changelog

## [1.0.2] - 2026-12-13

### Changed

- Clarified internal business use permissions in the Non-Commercial Source-Available License while preserving third-party resale and SaaS restrictions.
- Updated `README.md` with contributor guidelines, issue reporting links, and aligned license documentation.
- Added repository collaboration templates (`CONTRIBUTING.md`, PR and Issue templates).

## [1.0.1] - 2026-12-12

### Changed

- Switched license to Non-Commercial Source-Available License with Contributor Pull Request terms.
- Updated `package.json` license metadata (`SEE LICENSE IN LICENSE`).

## [1.0.0] - 2026-12-12

### Added

- **Mode A & Mode B Editing:** Native `.kes` custom editor with syntax highlighting & snippets, plus zero-adoption visualization for existing `.sql`, `pg_dump`, `mysqldump`, Prisma, Drizzle, SQLAlchemy files, and merged `migrations/` folders (with `.kes.json` sidecar layouts).
- **Database Security & Correctness Engine:** Effective Permission Analyzer (`SCHEMA USAGE`, `GRANT`/`REVOKE`, column-level grants, `DEFAULT PRIVILEGES`, role inheritance, `BYPASSRLS`, `PERMISSIVE`/`RESTRICTIVE` RLS policies, view `security_invoker`, and sensitive-column `UPDATE` leak detection), expanded anti-pattern & redundant index auditor, and explicit Migration Trust Status badges.
- **Team Review & Consistency:** Supabase `database.types.ts` drift analyzer & direct `.kes` import, ORM-vs-SQL consistency checker, GitHub PR Schema Review Markdown generator, Markdown & searchable Static HTML Data Dictionary, Static SQL Query Impact Analyzer, and Workspace Rename Impact Scanner.
- **Advanced Behavioral Modeling:** Legacy implicit FK inference (`Infer` toggle with dashed purple links & 1-click `ALTER TABLE` SQL), self-referential loop arcs, `DEFAULT`/`CHECK`/`COMMENT` badges, multi-hop Trigger & Function Behavior Graph (with recursive loop detection), and PostgreSQL Partition & Inheritance Explorer.
- **Large-Schema Scale & Two-Way Canvas UX:** Content-hash parse cache & fast scale path (1,000 tables in ~130ms cold / <1ms cached), viewport culling, Work Area view tabs, collapsible schema boxes, Compact Mode, Orthogonal (90°) vs. Curved routing, resizable cards, Drag-to-Connect FKs, visual table/column rename & delete, Undo/Redo (`Ctrl+Z`/`Ctrl+Y`), and VS Code Light/Dark theme auto-sync.
- **Daily SQL & Migration Studio:** Phased zero-downtime `NOT NULL` conversion, safe `ENUM` modification, staged `NOT VALID` / `CONCURRENTLY` constraint validation with rollback SQL, resumable keyset-paginated batched backfills, verified Supabase/PostgREST nested query examples, and pgTAP / standalone SQL test generation.
- **AI Agent MCP Server, CLI & Verification:** Local stdio MCP server (`bin/kes-mcp.js`, read-only by default + `--allow-writes` gated tools with JSONL audit trail), CI/CD CLI (`bin/kes-cli.js`), Migration Sandbox Verifier (static + isolated local `psql` temp schema), and Dev/Staging/Prod Snapshot Compariso

# Changelog

## [1.0.0] - 2026-12-12

### Added

- **Mode A & Mode B Editing:** Native `.kes` custom editor with syntax highlighting & snippets, plus zero-adoption visualization for existing `.sql`, `pg_dump`, `mysqldump`, Prisma, Drizzle, SQLAlchemy files, and merged `migrations/` folders (with `.kes.json` sidecar layouts).
- **Database Security & Correctness Engine:** Effective Permission Analyzer (`SCHEMA USAGE`, `GRANT`/`REVOKE`, column-level grants, `DEFAULT PRIVILEGES`, role inheritance, `BYPASSRLS`, `PERMISSIVE`/`RESTRICTIVE` RLS policies, view `security_invoker`, and sensitive-column `UPDATE` leak detection), expanded anti-pattern & redundant index auditor, and explicit Migration Trust Status badges.
- **Team Review & Consistency:** Supabase `database.types.ts` drift analyzer & direct `.kes` import, ORM-vs-SQL consistency checker, GitHub PR Schema Review Markdown generator, Markdown & searchable Static HTML Data Dictionary, Static SQL Query Impact Analyzer, and Workspace Rename Impact Scanner.
- **Advanced Behavioral Modeling:** Legacy implicit FK inference (`Infer` toggle with dashed purple links & 1-click `ALTER TABLE` SQL), self-referential loop arcs, `DEFAULT`/`CHECK`/`COMMENT` badges, multi-hop Trigger & Function Behavior Graph (with recursive loop detection), and PostgreSQL Partition & Inheritance Explorer.
- **Large-Schema Scale & Two-Way Canvas UX:** Content-hash parse cache & fast scale path (1,000 tables in ~130ms cold / <1ms cached), viewport culling, Work Area view tabs, collapsible schema boxes, Compact Mode, Orthogonal (90°) vs. Curved routing, resizable cards, Drag-to-Connect FKs, visual table/column rename & delete, Undo/Redo (`Ctrl+Z`/`Ctrl+Y`), and VS Code Light/Dark theme auto-sync.
- **Daily SQL & Migration Studio:** Phased zero-downtime `NOT NULL` conversion, safe `ENUM` modification, staged `NOT VALID` / `CONCURRENTLY` constraint validation with rollback SQL, resumable keyset-paginated batched backfills, verified Supabase/PostgREST nested query examples, and pgTAP / standalone SQL test generation.
- **AI Agent MCP Server, CLI & Verification:** Local stdio MCP server (`bin/kes-mcp.js`, read-only by default + `--allow-writes` gated tools with JSONL audit trail), CI/CD CLI (`bin/kes-cli.js`), Migration Sandbox Verifier (static + isolated local `psql` temp schema), and Dev/Staging/Prod Snapshot Comparison.
