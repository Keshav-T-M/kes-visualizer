function buildPartitionInfo(tables, partitionChildren, indexes) {
  const tableMap = new Map();
  (tables || []).forEach((t) => {
    tableMap.set(t.id.toLowerCase(), t);
    tableMap.set(`${t.schema}.${t.name}`.toLowerCase(), t);
    tableMap.set(t.name.toLowerCase(), t);
  });

  const groups = [];
  const inheritanceTrees = [];
  const partitionWarnings = [];

  // 1. Declarative Partitioned Tables (PARTITION BY RANGE / LIST / HASH)
  const partitionedParents = (tables || []).filter((t) => t.partitioning);

  for (const parent of partitionedParents) {
    const pKey = parent.id.toLowerCase();
    const pShort = parent.name.toLowerCase();

    const children = (partitionChildren || [])
      .filter((ch) => ch.parentKey === pKey || ch.parentKey === pShort)
      .map((ch) => {
        const localIndexes = (indexes || []).filter(
          (idx) => idx.tableKey === ch.childId.toLowerCase() || idx.tableKey === ch.childName.toLowerCase()
        );
        return {
          id: ch.childId,
          schema: ch.childSchema,
          name: ch.childName,
          bound: ch.bound,
          isDefault: Boolean(ch.isDefault),
          indexes: localIndexes
        };
      });

    const hasDefaultPartition = children.some((c) => c.isDefault);
    const parentIndexes = (indexes || []).filter(
      (idx) => idx.tableKey === pKey || idx.tableKey === pShort
    );
    const warnings = [];

    if (children.length === 0) {
      const msg = `Partitioned table '${parent.id}' (${parent.partitioning.strategy}) has 0 child partitions defined — INSERTs will fail.`;
      warnings.push(msg);
      partitionWarnings.push({
        severity: "warn",
        category: "schema",
        table: parent.id,
        msg,
        fixSql: `CREATE TABLE ${parent.id}_default PARTITION OF ${parent.id} DEFAULT;`
      });
    } else if (!hasDefaultPartition && (parent.partitioning.strategy === "RANGE" || parent.partitioning.strategy === "LIST")) {
      const msg = `Partitioned table '${parent.id}' (${parent.partitioning.strategy}) has no DEFAULT partition — out-of-range INSERTs will error.`;
      warnings.push(msg);
      partitionWarnings.push({
        severity: "warn",
        category: "schema",
        table: parent.id,
        msg,
        fixSql: `CREATE TABLE ${parent.id}_default PARTITION OF ${parent.id} DEFAULT;`
      });
    }

    groups.push({
      parentId: parent.id,
      strategy: parent.partitioning.strategy,
      keys: parent.partitioning.keys,
      hasDefaultPartition,
      parentIndexes,
      children,
      warnings
    });
  }

  // 2. Classic PostgreSQL Table Inheritance (INHERITS (parent))
  for (const tbl of tables || []) {
    if (!tbl.inherits || !tbl.inherits.length) continue;
    tbl.inherits.forEach((rawParent) => {
      const resolved = tableMap.get(rawParent.toLowerCase()) || tableMap.get(rawParent.split(".").pop().toLowerCase());
      inheritanceTrees.push({
        childId: tbl.id,
        parentId: resolved ? resolved.id : rawParent
      });
    });
  }

  return {
    groups,
    inheritanceTrees,
    partitionWarnings
  };
}

module.exports = { buildPartitionInfo };