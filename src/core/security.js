const SENSITIVE_COL_REGEX =
  /^(role|user_role|is_admin|admin|is_superuser|permissions|plan|tier|subscription_status|credits|balance|verified|is_verified|email_verified|stripe_customer_id|password_hash|secret|api_key)$/i;

const BUILTIN_BYPASS_ROLES = new Set(["postgres", "service_role", "supabase_admin"]);
const SUPABASE_API_ROLES = new Set(["anon", "authenticated", "service_role"]);

function findSensitiveColumns(table) {
  return (table?.columns || [])
    .filter((c) => SENSITIVE_COL_REGEX.test(c.name))
    .map((c) => c.name);
}

function expandRoleMemberships(role, roleGrants) {
  const start = String(role || "authenticated").toLowerCase();
  const effective = new Set([start, "public"]);
  const queue = [start];

  while (queue.length) {
    const cur = queue.shift();
    for (const rg of roleGrants || []) {
      if (rg.memberRole === cur && !effective.has(rg.parentRole)) {
        effective.add(rg.parentRole);
        queue.push(rg.parentRole);
      }
    }
  }
  return effective;
}

function listAvailableRoles(securityModel) {
  const set = new Set(["anon", "authenticated", "service_role", "postgres"]);
  const sm = securityModel || {};

  Object.keys(sm.rolesMeta || {}).forEach((r) => set.add(r));
  (sm.policies || []).forEach((p) => (p.roles || []).forEach((r) => { if (r !== "public") set.add(r); }));
  (sm.privileges || []).forEach((p) => (p.roles || []).forEach((r) => { if (r !== "public") set.add(r); }));
  (sm.defaultPrivileges || []).forEach((p) => (p.roles || []).forEach((r) => { if (r !== "public") set.add(r); }));
  (sm.roleGrants || []).forEach((g) => { set.add(g.parentRole); set.add(g.memberRole); });

  return Array.from(set);
}

function matchesRoleSet(targetRoles, effectiveRoles) {
  return (targetRoles || []).some((r) => effectiveRoles.has(r));
}

function matchesOperation(privOp, requestedOp) {
  return privOp === "ALL" || privOp === requestedOp;
}

function evaluateTablePrivileges(table, effectiveRoles, operation, securityModel, assumeSupabaseDefaults) {
  const tableKey = table.id.toLowerCase();
  const shortKey = table.name.toLowerCase();
  const schemaLower = (table.schema || "public").toLowerCase();

  let hasTableOp = false;
  const grantedCols = new Set();
  const revokedCols = new Set();
  const sources = [];

  // 1. Optional Supabase default privileges on public schema
  if (
    assumeSupabaseDefaults &&
    schemaLower === "public" &&
    Array.from(effectiveRoles).some((r) => SUPABASE_API_ROLES.has(r))
  ) {
    hasTableOp = true;
    sources.push("Supabase default privileges on public schema");
  }

  // 2. Explicit ALTER DEFAULT PRIVILEGES
  for (const dp of securityModel.defaultPrivileges || []) {
    if (dp.objectType !== "TABLES" || dp.schema !== schemaLower) continue;
    if (!matchesRoleSet(dp.roles, effectiveRoles)) continue;
    for (const p of dp.privileges) {
      if (!matchesOperation(p.op, operation)) continue;
      if (dp.action === "GRANT") {
        hasTableOp = true;
        sources.push(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${dp.schema}`);
      } else {
        hasTableOp = false;
        sources.push(`REVOKED via ALTER DEFAULT PRIVILEGES IN SCHEMA ${dp.schema}`);
      }
    }
  }

  // 3. Explicit GRANT / REVOKE statements in order
  for (const stmt of securityModel.privileges || []) {
    if (!matchesRoleSet(stmt.roles, effectiveRoles)) continue;
    const isAllInSchema = stmt.scope === "all_tables" && stmt.schema === schemaLower;
    const isThisTable =
      stmt.scope === "table" && (stmt.tableKey === tableKey || stmt.tableKey === shortKey);
    if (!isAllInSchema && !isThisTable) continue;

    for (const p of stmt.privileges) {
      if (!matchesOperation(p.op, operation)) continue;

      if (stmt.action === "GRANT") {
        if (p.columns && p.columns.length) {
          p.columns.forEach((c) => {
            grantedCols.add(c);
            revokedCols.delete(c);
          });
          sources.push(`Column-level GRANT ${p.op} (${p.columns.join(", ")})`);
        } else {
          hasTableOp = true;
          revokedCols.clear();
          sources.push(isAllInSchema ? `GRANT ${p.op} ON ALL TABLES IN SCHEMA ${stmt.schema}` : `Explicit table GRANT ${p.op}`);
        }
      } else {
        if (p.columns && p.columns.length) {
          p.columns.forEach((c) => {
            grantedCols.delete(c);
            revokedCols.add(c);
          });
          sources.push(`Column-level REVOKE ${p.op} (${p.columns.join(", ")})`);
        } else {
          hasTableOp = false;
          grantedCols.clear();
          sources.push(isAllInSchema ? `REVOKE ${p.op} ON ALL TABLES IN SCHEMA ${stmt.schema}` : `Explicit table REVOKE ${p.op}`);
        }
      }
    }
  }

  const allColNames = (table.columns || []).map((c) => c.name.toLowerCase());
  const effectiveColumns = hasTableOp
    ? allColNames.filter((c) => !revokedCols.has(c))
    : allColNames.filter((c) => grantedCols.has(c));

  return {
    hasTableOp,
    hasColumnOp: grantedCols.size > 0,
    effectiveColumns,
    sources
  };
}

function evaluateSchemaUsage(schemaName, effectiveRoles, securityModel, assumeSupabaseDefaults) {
  const schemaLower = String(schemaName || "public").toLowerCase();
  let allowed = false;
  let reason = `No GRANT USAGE ON SCHEMA ${schemaLower} found for this role.`;

  if (schemaLower === "public" && assumeSupabaseDefaults) {
    allowed = true;
    reason = "Default USAGE granted on 'public' schema.";
  }

  for (const stmt of securityModel.privileges || []) {
    if (stmt.scope !== "schema" || stmt.schema !== schemaLower) continue;
    if (!matchesRoleSet(stmt.roles, effectiveRoles)) continue;
    const touchesUsage = stmt.privileges.some((p) => p.op === "USAGE" || p.op === "ALL");
    if (!touchesUsage) continue;

    if (stmt.action === "GRANT") {
      allowed = true;
      reason = `Explicit GRANT USAGE ON SCHEMA ${schemaLower}.`;
    } else {
      allowed = false;
      reason = `Explicit REVOKE USAGE ON SCHEMA ${schemaLower}.`;
    }
  }

  return { allowed, reason };
}

function analyzeEffectivePermissions(schemaData, opts = {}) {
  const table = (schemaData.tables || []).find((t) => t.id === opts.tableId);
  if (!table) return { error: `Table '${opts.tableId}' not found.` };

  const role = String(opts.role || "authenticated").toLowerCase();
  const operation = String(opts.operation || "SELECT").toUpperCase();
  const assumeSupabaseDefaults = opts.assumeSupabaseDefaults !== false;
  const sm = schemaData.securityModel || {};

  const effectiveRoles = expandRoleMemberships(role, sm.roleGrants);
  const inheritedList = Array.from(effectiveRoles).filter((r) => r !== role);
  const bypassRls = Array.from(effectiveRoles).some(
    (r) => BUILTIN_BYPASS_ROLES.has(r) || sm.rolesMeta?.[r]?.bypassRls || sm.rolesMeta?.[r]?.superuser
  );

  const steps = [];
  const recommendations = [];
  let verdict = "ALLOWED (POLICY-GATED)";
  let verdictLevel = "ok"; // ok | warn | danger | denied

  // Step 1: Role Inheritance & BYPASSRLS
  steps.push({
    stage: "Role & Inheritance",
    status: bypassRls ? "warn" : "info",
    detail:
      `Evaluating as '${role}' (effective roles: ${Array.from(effectiveRoles).join(", ")})` +
      (bypassRls ? " — BYPASSRLS / SUPERUSER active." : ".")
  });

  if (bypassRls) {
    verdict = "BYPASSES RLS";
    verdictLevel = "warn";
    steps.push({
      stage: "Authorization Short-Circuit",
      status: "warn",
      detail: `Role '${role}' bypasses Row-Level Security and has full access to '${table.id}' unless FORCE RLS is tested as non-bypass role.`
    });
    return {
      tableId: table.id,
      role,
      operation,
      inheritedRoles: inheritedList,
      verdict,
      verdictLevel,
      steps,
      recommendations
    };
  }

  // Step 2: Schema USAGE Check
  const schemaCheck = evaluateSchemaUsage(table.schema, effectiveRoles, sm, assumeSupabaseDefaults);
  steps.push({
    stage: `Schema USAGE (${table.schema})`,
    status: schemaCheck.allowed ? "pass" : "fail",
    detail: schemaCheck.reason
  });

  if (!schemaCheck.allowed) {
    verdict = "DENIED (42501)";
    verdictLevel = "denied";
    recommendations.push({
      text: `PostgreSQL throws 42501 permission denied for schema ${table.schema} before checking table grants or RLS.`,
      fixSql: `GRANT USAGE ON SCHEMA ${table.schema} TO ${role};`
    });
    return {
      tableId: table.id,
      role,
      operation,
      inheritedRoles: inheritedList,
      verdict,
      verdictLevel,
      steps,
      recommendations
    };
  }

  // Step 3: Table & Column-Level Privileges (GRANT / REVOKE / Default Privileges)
  const priv = evaluateTablePrivileges(table, effectiveRoles, operation, sm, assumeSupabaseDefaults);
  const hasAnyPrivilege = priv.hasTableOp || priv.hasColumnOp;

  steps.push({
    stage: `Table / Column ${operation} Privilege`,
    status: hasAnyPrivilege ? "pass" : "fail",
    detail: hasAnyPrivilege
      ? (priv.hasTableOp
          ? `Broad table-level ${operation} granted (${priv.sources.join(" → ")}).`
          : `Column-level ${operation} granted on: ${priv.effectiveColumns.join(", ")}.`)
      : `No ${operation} privilege granted on '${table.id}' for '${role}'.`
  });

  if (!hasAnyPrivilege) {
    verdict = "DENIED (42501)";
    verdictLevel = "denied";
    recommendations.push({
      text: `Missing object-level GRANT. Even with RLS policies configured, queries fail with 42501 permission denied for table ${table.id}.`,
      fixSql: `GRANT ${operation} ON TABLE ${table.id} TO ${role};`
    });
    return {
      tableId: table.id,
      role,
      operation,
      inheritedRoles: inheritedList,
      verdict,
      verdictLevel,
      steps,
      recommendations
    };
  }

  // Step 4: View Security Context (if View)
  if (table.isView) {
    steps.push({
      stage: "View Security Context",
      status: table.securityInvoker ? "pass" : "warn",
      detail: table.securityInvoker
        ? "View sets security_invoker = true (caller's RLS policies are enforced)."
        : "View runs as owner (SECURITY DEFINER behavior) and bypasses caller's RLS policies!"
    });
    if (!table.securityInvoker) {
      verdict = "SECURITY RISK";
      verdictLevel = "danger";
      recommendations.push({
        text: "Enable security_invoker so this view respects the querying user's RLS policies.",
        fixSql: `ALTER VIEW ${table.id} SET (security_invoker = true);`
      });
    }
    return {
      tableId: table.id,
      role,
      operation,
      inheritedRoles: inheritedList,
      verdict,
      verdictLevel,
      steps,
      recommendations
    };
  }

  // Step 5: Row-Level Security (RLS) & Policy Evaluation
  if (!table.rlsEnabled) {
    steps.push({
      stage: "Row-Level Security (RLS)",
      status: "fail",
      detail: `RLS is DISABLED on '${table.id}'. Every row is exposed to '${role}' for ${operation}!`
    });
    verdict = "SECURITY RISK";
    verdictLevel = "danger";
    recommendations.push({
      text: `Enable RLS immediately on '${table.id}' (or revoke ${operation} from '${role}').`,
      fixSql: `ALTER TABLE ${table.id} ENABLE ROW LEVEL SECURITY;`
    });
  } else {
    const tableKey = table.id.toLowerCase();
    const shortKey = table.name.toLowerCase();
    const matchingPolicies = (sm.policies || []).filter(
      (p) =>
        (p.tableKey === tableKey || p.tableKey === shortKey) &&
        (p.command === "ALL" || p.command === operation) &&
        matchesRoleSet(p.roles, effectiveRoles)
    );

    const permissive = matchingPolicies.filter((p) => p.mode !== "RESTRICTIVE");
    const restrictive = matchingPolicies.filter((p) => p.mode === "RESTRICTIVE");

    if (permissive.length === 0) {
      steps.push({
        stage: "Row-Level Security (RLS)",
        status: "fail",
        detail:
          `RLS is enabled, but 0 PERMISSIVE policies match role '${role}' for ${operation}. ` +
          (operation === "SELECT" ? "Queries will silently return 0 rows." : "Write queries will be rejected by RLS.")
      });
      verdict = "BLOCKED BY RLS";
      verdictLevel = "denied";
      recommendations.push({
        text: `Add a PERMISSIVE policy for '${role}' on ${operation} if access is intended.`,
        fixSql:
          operation === "INSERT"
            ? `CREATE POLICY "${role}_${table.name}_insert" ON ${table.id} FOR INSERT TO ${role} WITH CHECK (auth.uid() = user_id);`
            : `CREATE POLICY "${role}_${table.name}_${operation.toLowerCase()}" ON ${table.id} FOR ${operation} TO ${role} USING (auth.uid() = user_id);`
      });
    } else {
      const clauseNote =
        operation === "SELECT" || operation === "DELETE"
          ? "USING clause evaluated"
          : operation === "INSERT"
          ? "WITH CHECK clause evaluated"
          : "USING (existing row) + WITH CHECK (new row) evaluated";

      const permDesc = permissive
        .map((p) => `"${p.name}" [${p.usingExpr ? `USING (${p.usingExpr})` : ""}${p.withCheckExpr ? ` WITH CHECK (${p.withCheckExpr})` : ""}]`)
        .join(" OR ");

      steps.push({
        stage: `RLS Permissive Policies (${permissive.length} combined with OR)`,
        status: "pass",
        detail: `${clauseNote}: ${permDesc}`
      });

      if (restrictive.length > 0) {
        const restDesc = restrictive
          .map((p) => `"${p.name}" [${p.usingExpr || p.withCheckExpr || "expr"}]`)
          .join(" AND ");
        steps.push({
          stage: `RLS Restrictive Policies (${restrictive.length} combined with AND)`,
          status: "info",
          detail: `All must also pass: ${restDesc}`
        });
      }

      // Check for overly broad USING(true) / WITH CHECK(true) on write ops or anon
      const wideOpen = permissive.some((p) => {
        const expr = operation === "INSERT" ? p.withCheckExpr : p.usingExpr || p.withCheckExpr;
        return /^\s*true\s*$/i.test(expr || "");
      });
      if (wideOpen && (operation !== "SELECT" || role === "anon")) {
        steps.push({
          stage: "Overly Broad Policy Expression",
          status: "warn",
          detail: `Policy allows ${operation} with literal 'true' for '${role}'. Verify this is intentional.`
        });
        verdict = "SECURITY RISK";
        verdictLevel = "danger";
      }
    }
  }

  // Step 6: Column-Level Security Check (Own-row UPDATE escalation on sensitive columns)
  if ((operation === "UPDATE" || operation === "INSERT") && verdict !== "BLOCKED BY RLS") {
    const sensitiveCols = findSensitiveColumns(table);
    const writableSensitive = sensitiveCols.filter((c) => priv.effectiveColumns.includes(c.toLowerCase()));

    if (writableSensitive.length > 0 && priv.hasTableOp) {
      const safeCols = table.columns
        .map((c) => c.name)
        .filter((c) => !sensitiveCols.includes(c) && !table.columns.find((col) => col.name === c)?.pk);

      steps.push({
        stage: "Column-Level Privilege Audit",
        status: "fail",
        detail:
          `SECURITY RISK: Broad table-level ${operation} lets '${role}' modify sensitive column(s): ` +
          `${writableSensitive.join(", ")} — even if an own-row RLS policy matches!`
      });
      verdict = "SECURITY RISK";
      verdictLevel = "danger";
      recommendations.push({
        text: `Revoke broad ${operation} and grant only safe columns to '${role}'.`,
        fixSql:
          `REVOKE ${operation} ON TABLE ${table.id} FROM ${role};\n` +
          `GRANT ${operation} (${safeCols.join(", ") || "name"}) ON TABLE ${table.id} TO ${role};`
      });
    } else if (sensitiveCols.length > 0 && !priv.hasTableOp) {
      steps.push({
        stage: "Column-Level Privilege Audit",
        status: "pass",
        detail: `Sensitive column(s) (${sensitiveCols.join(", ")}) are properly excluded from ${operation} column grants.`
      });
    }
  }

  // Step 7: SECURITY DEFINER Functions Warning
  const unsafeFns = (sm.functions || []).filter((f) => f.securityDefiner && !f.hasSearchPath);
  if (unsafeFns.length > 0) {
    steps.push({
      stage: "SECURITY DEFINER Functions",
      status: "warn",
      detail: `${unsafeFns.length} SECURITY DEFINER function(s) lack 'SET search_path' (${unsafeFns.map((f) => f.id).join(", ")}), which can bypass RLS or allow search_path hijacking.`
    });
  }

  return {
    tableId: table.id,
    role,
    operation,
    inheritedRoles: inheritedList,
    verdict,
    verdictLevel,
    steps,
    recommendations
  };
}

module.exports = {
  SENSITIVE_COL_REGEX,
  findSensitiveColumns,
  listAvailableRoles,
  analyzeEffectivePermissions
};