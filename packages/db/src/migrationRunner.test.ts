import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runMigrations, type MigrationClient, type MigrationFile } from "./migrationRunner.js";

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

const SAMPLE_MIGRATIONS: MigrationFile[] = [
  { version: "0001_initial.sql", sql: "-- m1", checksum: sha("-- m1") },
  { version: "0002_multi_attempt_traces.sql", sql: "-- m2", checksum: sha("-- m2") },
  { version: "0003_limits_and_accounting.sql", sql: "-- m3 unique(team_id,request_id)", checksum: sha("-- m3 unique(team_id,request_id)") },
  { version: "0004_guardrails_and_accounting.sql", sql: "-- m4 drop unique, add attempt_id", checksum: sha("-- m4 drop unique, add attempt_id") },
];

function createFakeMigrationClient(options: {
  initialJournal?: Array<{ version: string; checksum: string }>;
  existingCatalog?: {
    hasInitialTables?: boolean;
    hasMultiAttemptCols?: boolean;
    hasLimitsTables?: boolean;
    hasGuardrailsCols?: boolean;
  };
  twoReservationsForOneRequest?: boolean;
}) {
  const journal = new Map<string, string>(
    (options.initialJournal ?? []).map((r) => [r.version, r.checksum]),
  );
  const executedSql: string[] = [];
  let lockCount = 0;
  let uniqueRequestIndexPresent = false;
  let guardrailsApplied = Boolean(options.existingCatalog?.hasGuardrailsCols);
  let hasInitial = Boolean(options.existingCatalog?.hasInitialTables);
  let hasMulti = Boolean(options.existingCatalog?.hasMultiAttemptCols);
  let hasLimits = Boolean(options.existingCatalog?.hasLimitsTables);

  const client: MigrationClient = {
    query(sql: string, params?: unknown[]) {
      if (sql.includes("pg_advisory_lock")) {
        lockCount += 1;
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (sql.includes("pg_advisory_unlock")) {
        lockCount -= 1;
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (sql.includes("CREATE TABLE IF NOT EXISTS schema_migrations")) {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (sql.startsWith("SELECT version, checksum FROM schema_migrations")) {
        return Promise.resolve({
          rows: Array.from(journal.entries()).map(([version, checksum]) => ({
            version,
            checksum,
          })),
          rowCount: journal.size,
        });
      }
      if (sql.includes("INSERT INTO schema_migrations")) {
        journal.set(String(params?.[0]), String(params?.[1]));
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      if (sql.includes("to_regclass")) {
        const tableName = String(params?.[0]);
        const exists =
          (tableName === "public.teams" && hasInitial) ||
          (tableName === "public.team_budget_periods" && hasLimits) ||
          (tableName === "public.budget_reservations" && hasLimits) ||
          (tableName === "public.users" && false);
        return Promise.resolve({
          rows: [{ exists }],
          rowCount: 1,
        });
      }
      if (sql.includes("information_schema.columns")) {
        const col = String(params?.[1]);
        const exists =
          (col === "ordinal" && hasMulti) ||
          (col === "attempt_id" && guardrailsApplied) ||
          (col === "policy_decision" && guardrailsApplied);
        return Promise.resolve({ rows: [{ exists }], rowCount: 1 });
      }
      if (sql.includes("pg_indexes")) {
        const idx = String(params?.[0]);
        const exists =
          (idx === "budget_reservations_attempt_idx" && guardrailsApplied) ||
          (idx === "budget_reservations_request_idx" && uniqueRequestIndexPresent);
        return Promise.resolve({ rows: [{ exists }], rowCount: 1 });
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      executedSql.push(sql);
      if (sql.includes("-- m1")) hasInitial = true;
      if (sql.includes("-- m2")) hasMulti = true;
      if (sql.includes("-- m3")) {
        if (options.twoReservationsForOneRequest && guardrailsApplied) {
          return Promise.reject(new Error("duplicate key value violates unique index budget_reservations_request_idx"));
        }
        hasLimits = true;
        uniqueRequestIndexPresent = true;
      }
      if (sql.includes("-- m4")) {
        guardrailsApplied = true;
        uniqueRequestIndexPresent = false;
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  };

  return { client, executedSql, journal, getLockCount: () => lockCount };
}

describe("04A Phase 1 regression: transactional migration runner", () => {
  it("applies fresh migrations in order, records checksums, and skips re-runs idempotently", async () => {
    const fake = createFakeMigrationClient({});
    const first = await runMigrations(fake.client, SAMPLE_MIGRATIONS);
    expect(first.applied).toEqual(SAMPLE_MIGRATIONS.map((m) => m.version));
    expect(first.baselined).toEqual([]);
    expect(fake.getLockCount()).toBe(0);

    const second = await runMigrations(fake.client, SAMPLE_MIGRATIONS);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(SAMPLE_MIGRATIONS.map((m) => m.version));
  });

  it("safely baselines an already-migrated unjournaled DB through 0004 without replaying 0003 on multi-reservation data", async () => {
    const fake = createFakeMigrationClient({
      existingCatalog: {
        hasInitialTables: true,
        hasMultiAttemptCols: true,
        hasLimitsTables: true,
        hasGuardrailsCols: true,
      },
      twoReservationsForOneRequest: true,
    });

    const res = await runMigrations(fake.client, SAMPLE_MIGRATIONS);
    expect(res.baselined).toEqual(SAMPLE_MIGRATIONS.map((m) => m.version));
    expect(res.applied).toEqual([]);
    expect(fake.executedSql).toEqual([]);
  });

  it("rejects checksum drift on an already-applied migration", async () => {
    const fake = createFakeMigrationClient({
      initialJournal: [{ version: "0001_initial.sql", checksum: "different-checksum" }],
    });
    await expect(runMigrations(fake.client, SAMPLE_MIGRATIONS)).rejects.toThrow(/checksum mismatch/i);
  });
});
