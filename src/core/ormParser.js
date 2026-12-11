const ORM_DIALECT_META = {
  prisma: { label: "PRISMA ORM", defaultSchema: "public" },
  drizzle: { label: "DRIZZLE ORM", defaultSchema: "public" },
  sqlalchemy: { label: "SQLALCHEMY (PYTHON)", defaultSchema: "public" }
};

function parsePrisma(body) {
  const tables = [];
  const relations = [];
  const enums = new Map();

  const enumRegex = /enum\s+(\w+)\s*\{([\s\S]*?)\}/g;
  let em;
  while ((em = enumRegex.exec(body)) !== null) {
    const vals = em[2]
      .split(/\r?\n/)
      .map((l) => l.replace(/\/\/.*$/, "").trim())
      .filter(Boolean);
    enums.set(em[1].toLowerCase(), { name: em[1], values: vals });
  }

  const modelRegex = /model\s+(\w+)\s*\{([\s\S]*?)\}/g;
  let mm;
  while ((mm = modelRegex.exec(body)) !== null) {
    const tableName = mm[1];
    const lines = mm[2].split(/\r?\n/);
    const columns = [];
    const compositePks = new Set();
    const indexed = new Set();

    for (const rawLine of lines) {
      const line = rawLine.replace(/\/\/.*$/, "").trim();
      if (!line) continue;

      const idBlock = line.match(/^@@id\(\[([^\]]+)\]\)/);
      if (idBlock) {
        idBlock[1].split(",").forEach((c) => compositePks.add(c.trim()));
        continue;
      }
      const idxBlock = line.match(/^@@(?:index|unique)\(\[([^\]]+)\]/);
      if (idxBlock) {
        idxBlock[1].split(",").forEach((c) => indexed.add(c.trim()));
        continue;
      }
      if (line.startsWith("@@")) continue;

      const fieldMatch = line.match(/^(\w+)\s+([A-Za-z0-9_]+)(\[\])?(\?)?(.*)$/);
      if (!fieldMatch) continue;

      const colName = fieldMatch[1];
      const rawType = fieldMatch[2];
      const isArray = Boolean(fieldMatch[3]);
      const isOptional = Boolean(fieldMatch[4]);
      const attrs = fieldMatch[5] || "";

      const relMatch = attrs.match(
        /@relation\([^)]*fields:\s*\[([^\]]+)\][^)]*references:\s*\[([^\]]+)\]([^)]*)\)/
      );
      if (relMatch) {
        const localCols = relMatch[1].split(",").map((s) => s.trim());
        const refCols = relMatch[2].split(",").map((s) => s.trim());
        const onDel = relMatch[3].match(/onDelete:\s*(\w+)/i);
        const onDelete = onDel ? `ON DELETE ${onDel[1].toUpperCase()}` : "";

        localCols.forEach((lCol, idx) => {
          relations.push({
            fromSchema: "public",
            fromTable: tableName,
            fromCol: lCol,
            toSchema: "public",
            toTable: rawType,
            toCol: refCols[idx] || "id",
            onDelete
          });
        });
        continue;
      }

      if (isArray && !enums.has(rawType.toLowerCase())) continue;
      if (/@relation\b/.test(attrs)) continue;

      const isPk = /@id\b/.test(attrs);
      const isUnique = /@unique\b/.test(attrs);

      columns.push({
        name: colName,
        type: rawType.toUpperCase(),
        pk: isPk,
        fk: false,
        unique: isUnique,
        notNull: !isOptional
      });
    }

    columns.forEach((c) => {
      if (compositePks.has(c.name)) c.pk = true;
    });

    if (columns.length) {
      tables.push({ schema: "public", name: tableName, isView: false, columns, indexedLocal: indexed });
    }
  }

  if (!tables.length) {
    return { error: "No valid Prisma 'model Name { ... }' definitions found." };
  }

  const indexedCols = new Set();
  tables.forEach((t) => {
    (t.indexedLocal || []).forEach((c) => indexedCols.add(`${t.name.toLowerCase()}.${c.toLowerCase()}`));
    delete t.indexedLocal;
  });

  return {
    dialectLabel: ORM_DIALECT_META.prisma.label,
    defaultSchema: "public",
    tables,
    relations,
    enums,
    rlsTables: new Set(),
    policyCounts: new Map(),
    indexedCols
  };
}

function parseDrizzle(body) {
  const tables = [];
  const relations = [];
  const varToTable = new Map();

  const tblHeaderRegex =
    /(?:export\s+)?const\s+(\w+)\s*=\s*(?:pgTable|mysqlTable|sqliteTable)\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*\{([\s\S]*?)\}\s*(?:,|\))/g;

  let m;
  const rawDefs = [];
  while ((m = tblHeaderRegex.exec(body)) !== null) {
    varToTable.set(m[1], m[2]);
    rawDefs.push({ varName: m[1], tableName: m[2], block: m[3] });
  }

  if (!rawDefs.length) {
    return { error: "No Drizzle pgTable / mysqlTable / sqliteTable definitions found." };
  }

  for (const def of rawDefs) {
    const columns = [];
    const lines = def.block.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.replace(/\/\/.*$/, "").trim();
      if (!line) continue;

      const colMatch = line.match(/^(\w+)\s*:\s*(\w+)\s*\(([^)]*)\)(.*)$/);
      if (!colMatch) continue;

      const propName = colMatch[1];
      const fnType = colMatch[2].toUpperCase();
      const firstArg = colMatch[3].match(/['"`]([^'"`]+)['"`]/);
      const colName = firstArg ? firstArg[1] : propName;
      const chain = colMatch[4] || "";

      const isPk = /\.primaryKey\s*\(/.test(chain);
      const isUnique = /\.unique\s*\(/.test(chain);
      const notNull = /\.notNull\s*\(/.test(chain) || isPk;

      let isFk = false;
      const refMatch = chain.match(/\.references\s*\(\s*\(\)\s*=>\s*(\w+)\.(\w+)(?:,\s*\{([^}]*)\})?\s*\)/);
      if (refMatch) {
        const targetVar = refMatch[1];
        const targetCol = refMatch[2];
        const refOpts = refMatch[3] || "";
        const onDel = refOpts.match(/onDelete\s*:\s*['"`]([^'"`]+)['"`]/i);

        isFk = true;
        relations.push({
          fromSchema: "public",
          fromTable: def.tableName,
          fromCol: colName,
          toSchema: "public",
          toTable: varToTable.get(targetVar) || targetVar,
          toCol: targetCol,
          onDelete: onDel ? `ON DELETE ${onDel[1].toUpperCase()}` : ""
        });
      }

      columns.push({ name: colName, type: fnType, pk: isPk, fk: isFk, unique: isUnique, notNull });
    }

    if (columns.length) {
      tables.push({ schema: "public", name: def.tableName, isView: false, columns });
    }
  }

  return {
    dialectLabel: ORM_DIALECT_META.drizzle.label,
    defaultSchema: "public",
    tables,
    relations,
    enums: new Map(),
    rlsTables: new Set(),
    policyCounts: new Map(),
    indexedCols: new Set()
  };
}

function parseSqlAlchemy(body) {
  const tables = [];
  const relations = [];
  const indexedCols = new Set();

  // Fixed JS end-of-string lookahead: (?![\s\S]) instead of \Z
  const classRegex = /^class\s+(\w+)\s*\([^)]*\)\s*:([\s\S]*?)(?=^class\s+|(?![\s\S]))/gm;
  let cm;

  while ((cm = classRegex.exec(body)) !== null) {
    const className = cm[1];
    const block = cm[2];

    const tnMatch = block.match(/__tablename__\s*=\s*['"]([^'"]+)['"]/);
    const tableName = tnMatch ? tnMatch[1] : className.toLowerCase();
    const columns = [];

    const lines = block.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line || line.startsWith("__") || line.startsWith("def ")) continue;

      const colMatch = line.match(
        /^(\w+)\s*(?::\s*Mapped\[[^\]]+\])?\s*=\s*(?:db\.)?(?:Column|mapped_column)\s*\((.*)\)\s*$/
      );
      if (!colMatch) continue;

      const colName = colMatch[1];
      const args = colMatch[2];

      const typeMatch = args.match(
        /\b(?:db\.)?(Integer|BigInteger|SmallInteger|String|Text|Boolean|Float|Numeric|Decimal|DateTime|Date|JSON|JSONB|UUID)\s*(?:\([^)]*\))?/
      );
      const colType = typeMatch ? typeMatch[0].replace(/^db\./, "").toUpperCase() : "COLUMN";

      const isPk = /primary_key\s*=\s*True/.test(args);
      const isUnique = /unique\s*=\s*True/.test(args);
      const isIndexed = /index\s*=\s*True/.test(args);
      const notNull = /nullable\s*=\s*False/.test(args) || isPk;

      if (isIndexed) {
        indexedCols.add(`${tableName.toLowerCase()}.${colName.toLowerCase()}`);
      }

      let isFk = false;
      const fkMatch = args.match(
        /ForeignKey\s*\(\s*['"]([^'"]+)['"](?:[^)]*ondelete\s*=\s*['"]([^'"]+)['"])?/i
      );
      if (fkMatch) {
        const refParts = fkMatch[1].split(".");
        const toCol = refParts.pop() || "id";
        const toTable = refParts.pop() || "";
        const toSchema = refParts.pop() || "public";
        const onDelete = fkMatch[2] ? `ON DELETE ${fkMatch[2].toUpperCase()}` : "";

        if (toTable) {
          isFk = true;
          relations.push({
            fromSchema: "public",
            fromTable: tableName,
            fromCol: colName,
            toSchema,
            toTable,
            toCol,
            onDelete
          });
        }
      }

      columns.push({ name: colName, type: colType, pk: isPk, fk: isFk, unique: isUnique, notNull });
    }

    if (columns.length) {
      tables.push({ schema: "public", name: tableName, isView: false, columns });
    }
  }

  if (!tables.length) {
    return { error: "No SQLAlchemy model classes with Column()/mapped_column() definitions found." };
  }

  return {
    dialectLabel: ORM_DIALECT_META.sqlalchemy.label,
    defaultSchema: "public",
    tables,
    relations,
    enums: new Map(),
    rlsTables: new Set(),
    policyCounts: new Map(),
    indexedCols
  };
}

function parseOrmSchema(body, dialect) {
  if (dialect === "prisma") return parsePrisma(body);
  if (dialect === "drizzle") return parseDrizzle(body);
  if (dialect === "sqlalchemy") return parseSqlAlchemy(body);
  return { error: `Unsupported ORM dialect '${dialect}'.` };
}

module.exports = { ORM_DIALECT_META, parseOrmSchema };