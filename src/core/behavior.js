function cleanIdent(raw) {
  return String(raw || "").trim().replace(/^["`[]|["`\]]$/g, "");
}

function extractFunctionBody(fullStmt) {
  const s = String(fullStmt || "");
  const dollarMatch = s.match(/(\$[A-Za-z0-9_]*\$)([\s\S]*?)\1/);
  if (dollarMatch) return dollarMatch[2];
  const asQuote = s.match(/\bAS\s+'([\s\S]*)'/i);
  if (asQuote) return asQuote[1].replace(/''/g, "'");
  return s;
}

function stripSqlComments(sql) {
  return String(sql || "")
    .replace(/--.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function resolveTable(rawRef, tableLookup) {
  const cleaned = cleanIdent(rawRef).toLowerCase();
  const short = cleaned.split(".").pop();
  return tableLookup.get(cleaned) || tableLookup.get(short) || null;
}

function analyzeFunctionBody(fn, tableLookup, fnLookup) {
  const body = stripSqlComments(extractFunctionBody(fn.body || ""));
  const writes = [];
  const reads = new Set();
  const calls = new Set();
  const writeSeen = new Set();

  const addWrite = (op, rawRef) => {
    const resolved = resolveTable(rawRef, tableLookup) || cleanIdent(rawRef);
    if (!resolved) return;
    const sig = `${op}:${resolved.toLowerCase()}`;
    if (!writeSeen.has(sig)) {
      writeSeen.add(sig);
      writes.push({ operation: op, tableId: resolved });
    }
  };

  for (const m of body.matchAll(/\bINSERT\s+INTO\s+([^\s(;,]+)/gi)) addWrite("INSERT", m[1]);
  for (const m of body.matchAll(/\bUPDATE\s+(?:ONLY\s+)?([^\s;,]+)/gi)) addWrite("UPDATE", m[1]);
  for (const m of body.matchAll(/\bDELETE\s+FROM\s+(?:ONLY\s+)?([^\s;,]+)/gi)) addWrite("DELETE", m[1]);

  for (const m of body.matchAll(/\b(?:FROM|JOIN)\s+([^\s(;,]+)/gi)) {
    const resolved = resolveTable(m[1], tableLookup);
    if (resolved) reads.add(resolved);
  }

  for (const m of body.matchAll(/\b(?:PERFORM|SELECT|CALL)\s+(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/gi)) {
    const calleeName = m[1].toLowerCase();
    const targetFn = fnLookup.get(calleeName);
    if (targetFn) calls.add(targetFn.id);
  }

  return {
    id: fn.id,
    name: fn.name,
    securityDefiner: Boolean(fn.securityDefiner),
    writes,
    reads: Array.from(reads),
    calls: Array.from(calls)
  };
}

function formatTreeLines(node, prefix = "", isLast = true, isRoot = true) {
  const lines = [];
  const branch = isRoot ? "" : isLast ? "+-- " : "|-- ";

  if (node.kind === "table") {
    lines.push(`${prefix}${branch}${node.label}`);
  } else if (node.kind === "trigger") {
    lines.push(`${prefix}${branch}${node.timing} ${node.events.join(" OR ")} trigger [${node.name}]`);
  } else if (node.kind === "function") {
    lines.push(
      `${prefix}${branch}${node.name}()${node.securityDefiner ? " [SECURITY DEFINER]" : ""}${node.recursive ? " [RECURSIVE CYCLE]" : ""}`
    );
  } else if (node.kind === "write") {
    lines.push(`${prefix}${branch}[${node.operation}] ${node.tableId}${node.recursive ? " [RECURSIVE LOOP]" : ""}`);
  }

  const nextPrefix = isRoot ? "" : prefix + (isLast ? "      " : "|     ");
  const children = node.children || [];
  children.forEach((child, idx) => {
    lines.push(...formatTreeLines(child, nextPrefix, idx === children.length - 1, false));
  });
  return lines;
}

function buildBehaviorGraph(tables, triggers, functions) {
  const tableLookup = new Map();
  (tables || []).forEach((t) => {
    tableLookup.set(t.id.toLowerCase(), t.id);
    tableLookup.set(`${t.schema}.${t.name}`.toLowerCase(), t.id);
    tableLookup.set(t.name.toLowerCase(), t.id);
  });

  const fnLookup = new Map();
  (functions || []).forEach((fn) => {
    fnLookup.set(fn.id.toLowerCase(), fn);
    fnLookup.set(fn.name.toLowerCase(), fn);
  });

  const analyzedFns = new Map();
  (functions || []).forEach((fn) => {
    analyzedFns.set(fn.id.toLowerCase(), analyzeFunctionBody(fn, tableLookup, fnLookup));
  });

  const triggersByTable = new Map();
  (triggers || []).forEach((tr) => {
    const tid = resolveTable(tr.tableId, tableLookup) || tr.tableId;
    if (!triggersByTable.has(tid)) triggersByTable.set(tid, []);
    triggersByTable.get(tid).push(tr);
  });

  const recursiveWarnings = [];
  const tableGraphs = {};

  function expandFunction(fnRef, stackFns, stackTriggers, indirectWrites) {
    const fnKey = String(fnRef || "").toLowerCase();
    const fnShort = fnKey.split(".").pop();
    const info = analyzedFns.get(fnKey) || analyzedFns.get(fnShort);
    const fnLabel = info ? info.id : fnRef;

    if (stackFns.has(fnLabel.toLowerCase())) {
      recursiveWarnings.push(`Recursive function call detected: ${Array.from(stackFns).join(" -> ")} -> ${fnLabel}`);
      return { kind: "function", name: fnLabel, securityDefiner: Boolean(info?.securityDefiner), recursive: true, children: [] };
    }

    const nextFnStack = new Set(stackFns);
    nextFnStack.add(fnLabel.toLowerCase());
    const children = [];

    if (info) {
      for (const callee of info.calls) {
        children.push(expandFunction(callee, nextFnStack, stackTriggers, indirectWrites));
      }

      for (const w of info.writes) {
        indirectWrites.add(w.tableId);
        const wNode = { kind: "write", operation: w.operation, tableId: w.tableId, recursive: false, children: [] };

        // Follow cascading triggers on the target table matching this write operation
        const nextTriggers = (triggersByTable.get(w.tableId) || []).filter((t) =>
          t.events.includes(w.operation)
        );
        for (const nt of nextTriggers) {
          const trigKey = `${w.tableId.toLowerCase()}:${nt.name.toLowerCase()}`;
          if (stackTriggers.has(trigKey)) {
            wNode.recursive = true;
            recursiveWarnings.push(
              `Recursive trigger loop detected involving '${nt.name}' on '${w.tableId}' (${w.operation}).`
            );
          } else {
            const nextTrigStack = new Set(stackTriggers);
            nextTrigStack.add(trigKey);
            wNode.children.push({
              kind: "trigger",
              name: nt.name,
              timing: nt.timing,
              events: nt.events,
              children: [expandFunction(nt.functionName, nextFnStack, nextTrigStack, indirectWrites)]
            });
          }
        }
        children.push(wNode);
      }
    }

    return {
      kind: "function",
      name: fnLabel,
      securityDefiner: Boolean(info?.securityDefiner),
      reads: info?.reads || [],
      recursive: false,
      children
    };
  }

  for (const [tableId, tblTriggers] of triggersByTable.entries()) {
    const indirectWrites = new Set();
    const root = {
      kind: "table",
      label: tableId,
      children: tblTriggers.map((tr) => {
        const trigStack = new Set([`${tableId.toLowerCase()}:${tr.name.toLowerCase()}`]);
        return {
          kind: "trigger",
          name: tr.name,
          timing: tr.timing,
          events: tr.events,
          children: [expandFunction(tr.functionName, new Set(), trigStack, indirectWrites)]
        };
      })
    };

    tableGraphs[tableId] = {
      tableId,
      triggerCount: tblTriggers.length,
      indirectWrites: Array.from(indirectWrites),
      tree: root,
      chainText: formatTreeLines(root).join("\n")
    };
  }

  return {
    tableGraphs,
    tablesWithTriggers: Object.keys(tableGraphs),
    recursiveWarnings: Array.from(new Set(recursiveWarnings))
  };
}

module.exports = { buildBehaviorGraph };