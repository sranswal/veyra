import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface MigrationFile {
  version: string;
  sql: string;
  checksum: string;
}

export interface MigrationClient {
  query(sql: string, params?: unknown[]): Promise<{
    rows: Array<Record<string, unknown>>;
    rowCount?: number | null;
  }>;
}

export interface MigrationRunResult {
  applied: string[];
  baselined: string[];
  skipped: string[];
}

const MIGRATION_LOCK_KEY = 782_451_092;

export function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  return readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
    .map((version) => {
      const sql = readFileSync(resolve(migrationsDir, version), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      return { version, sql, checksum };
    });
}

async function tableExists(client: MigrationClient, qualifiedName: string): Promise<boolean> {
  const res = await client.query("SELECT to_regclass($1) IS NOT NULL AS exists", [
    qualifiedName,
  ]);
  return Boolean(res.rows[0]?.exists);
}

async function columnExists(
  client: MigrationClient,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
     ) AS exists`,
    [tableName, columnName],
  );
  return Boolean(res.rows[0]?.exists);
}

async function indexExists(client: MigrationClient, indexName: string): Promise<boolean> {
  const res = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM pg_indexes
       WHERE schemaname = 'public' AND indexname = $1
     ) AS exists`,
    [indexName],
  );
  return Boolean(res.rows[0]?.exists);
}

/**
 * Verifies whether a migration's concrete schema post-condition is already present
 * on an unjournaled database so we safely baseline ONLY verified existing migrations
 * (and never replay 0003 over a 0004 multi-reservation schema!).
 */
async function verifyAlreadyMigratedSignature(
  client: MigrationClient,
  version: string,
): Promise<boolean> {
  if (version === "0001_initial.sql") {
    return tableExists(client, "public.teams");
  }
  if (version === "0002_multi_attempt_traces.sql") {
    return columnExists(client, "trace_attempts", "ordinal");
  }
  if (version === "0003_limits_and_accounting.sql") {
    const hasPeriods = await tableExists(client, "public.team_budget_periods");
    const hasReservations = await tableExists(client, "public.budget_reservations");
    if (!hasPeriods || !hasReservations) return false;
    // Accept EITHER the 0003 index OR the 0004 upgraded multi-attempt index shape!
    const has0003Idx = await indexExists(client, "budget_reservations_request_idx");
    const has0004Idx = await indexExists(client, "budget_reservations_attempt_idx");
    return has0003Idx || has0004Idx;
  }
  if (version === "0004_guardrails_and_accounting.sql") {
    const hasAttemptId = await columnExists(client, "budget_reservations", "attempt_id");
    const hasAttemptIdx = await indexExists(client, "budget_reservations_attempt_idx");
    const hasOldIdx = await indexExists(client, "budget_reservations_request_idx");
    const hasPolicyCol = await columnExists(client, "trace_requests", "policy_decision");
    return hasAttemptId && hasAttemptIdx && !hasOldIdx && hasPolicyCol;
  }
  if (version === "0005_workspace_auth.sql") {
    return tableExists(client, "public.users");
  }
  if (version === "0006_team_administration.sql") {
    return tableExists(client, "public.admin_audit_events");
  }
  if (version === "0007_routing_privacy_chaos.sql") {
    const hasRouteKey = await columnExists(client, "trace_requests", "route_key");
    const hasTopicsVer = await columnExists(client, "teams", "blocked_topics_version");
    const hasPubBy = await columnExists(client, "route_snapshots", "published_by_login");
    return hasRouteKey && hasTopicsVer && hasPubBy;
  }
  if (version === "0008_refund_sandbox.sql") {
    const hasOrders = await tableExists(client, "public.mock_orders");
    const hasReceipts = await tableExists(client, "public.mock_refund_receipts");
    return hasOrders && hasReceipts;
  }
  if (version === "0009_prompts_and_evals.sql") {
    const hasPrompts = await tableExists(client, "public.prompts");
    const hasRuns = await tableExists(client, "public.eval_runs");
    const hasPromptCol = await columnExists(client, "trace_requests", "prompt_name");
    return hasPrompts && hasRuns && hasPromptCol;
  }
  if (version === "0010_service_key_scopes_and_semantic_cache.sql") {
    const hasScopes = await columnExists(client, "api_keys", "key_scopes");
    const hasCacheCfg = await tableExists(client, "public.route_cache_configs");
    const hasCacheEntries = await tableExists(client, "public.semantic_cache_entries");
    const hasTraceReason = await columnExists(client, "trace_requests", "cache_reason");
    return hasScopes && hasCacheCfg && hasCacheEntries && hasTraceReason;
  }
  if (version === "0011_approved_faq_records.sql") {
    const hasFaq = await tableExists(client, "public.approved_faq_records");
    const hasFaqId = await columnExists(client, "semantic_cache_entries", "approved_faq_id");
    return hasFaq && hasFaqId;
  }
  return false;
}

/**
 * Ordered transactional migration runner with SHA-256 checksum verification,
 * PostgreSQL advisory locking, and safe catalog-verified baselining for existing
 * unjournaled databases through 0004.
 */
export async function runMigrations(
  client: MigrationClient,
  migrations: readonly MigrationFile[],
): Promise<MigrationRunResult> {
  const applied: string[] = [];
  const baselined: string[] = [];
  const skipped: string[] = [];

  await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version text PRIMARY KEY,
         checksum text NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );

    const existingRes = await client.query(
      "SELECT version, checksum FROM schema_migrations ORDER BY version ASC",
    );
    const journal = new Map<string, string>();
    for (const row of existingRes.rows) {
      if (typeof row.version === "string" && typeof row.checksum === "string") {
        journal.set(row.version, row.checksum);
      }
    }

    const canCheckBaseline = journal.size === 0;

    for (const migration of migrations) {
      const recordedChecksum = journal.get(migration.version);
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== migration.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${migration.version} (expected ${recordedChecksum}, got ${migration.checksum}).`,
          );
        }
        skipped.push(migration.version);
        continue;
      }

      if (canCheckBaseline) {
        const alreadyPresent = await verifyAlreadyMigratedSignature(
          client,
          migration.version,
        );
        if (alreadyPresent) {
          await client.query(
            `INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`,
            [migration.version, migration.checksum],
          );
          baselined.push(migration.version);
          continue;
        }
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`,
          [migration.version, migration.checksum],
        );
        await client.query("COMMIT");
        applied.push(migration.version);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    return { applied, baselined, skipped };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
  }
}
