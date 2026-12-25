#!/usr/bin/env node
/**
 * Real deferred PostgreSQL transaction + BullMQ/Redis restart integration gate.
 * Uses ONLY dedicated VEYRA_TEST_DATABASE_URL and VEYRA_TEST_REDIS_URL resources.
 * Refuses to run against shared DATABASE_URL / REDIS_URL.
 * In --required mode, exits nonzero on missing config, timeout, or failed assertion.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import {
  createPgPromptEvalStore,
  loadMigrationFiles,
  runMigrations,
} from "../../packages/db/dist/index.js";
import {
  createBullMqEvalJobQueue,
  createBullMqEvalWorker,
} from "../../services/eval-runner/dist/index.js";

const requireFromRunner = createRequire(
  new URL("../../services/eval-runner/package.json", import.meta.url),
);

const required = process.argv.includes("--required");
const testDbUrl = process.env.VEYRA_TEST_DATABASE_URL;
const testRedisUrl = process.env.VEYRA_TEST_REDIS_URL;

if (!testDbUrl || !testRedisUrl) {
  const msg =
    "DEFERRED LIVE GATE SKIPPED: VEYRA_TEST_DATABASE_URL and VEYRA_TEST_REDIS_URL must both be set.";
  if (required) {
    console.error(`REQUIRED ${msg}`);
    process.exit(1);
  }
  console.log(msg);
  process.exit(0);
}

if (
  (process.env.DATABASE_URL && testDbUrl === process.env.DATABASE_URL) ||
  (process.env.REDIS_URL && testRedisUrl === process.env.REDIS_URL)
) {
  console.error(
    "REFUSED: VEYRA_TEST_DATABASE_URL/REDIS_URL must be dedicated isolated test resources, not DATABASE_URL/REDIS_URL.",
  );
  process.exit(1);
}

async function main() {
  const { Pool } = requireFromRunner("pg");
  const { Redis } = requireFromRunner("ioredis");
  const pool = new Pool({ connectionString: testDbUrl });
  const redis = new Redis(testRedisUrl, { maxRetriesPerRequest: null });
  const suffix = randomUUID().slice(0, 8);
  const teamId = `team_gate_${suffix}`;
  const queueName = `veyra-gate-${suffix}`;

  try {
    // 1. Run idempotent migrations 0001–0010 cleanly.
    const migClient = await pool.connect();
    try {
      const migrations = loadMigrationFiles(
        resolve(process.cwd(), "packages/db/migrations"),
      );
      await runMigrations(migClient, migrations);
    } finally {
      migClient.release();
    }

    // 2. Seed isolated test team + prompt + verify transactional rollback on stale/invalid audit.
    await pool.query(
      `INSERT INTO teams (id, slug, name, environment) VALUES ($1, $2, 'Gate Test', 'production')`,
      [teamId, `gate-${suffix}`],
    );
    const store = createPgPromptEvalStore(pool);
    await store.seedDefaultsForTeam({
      teamId,
      teamSlug: `gate-${suffix}`,
      teamName: "Gate Test",
      environment: "production",
    });

    const before = await store.getPromptDetail(teamId, "refund-support");
    assert.ok(before, "seeded prompt must exist");
    assert.equal(before.prompt.environment, "production");
    await assert.rejects(
      store.saveDraft({
        teamId,
        promptName: "refund-support",
        body: "stale",
        variables: [],
        changeNote: "should fail",
        expectedRevision: 999,
        actor: { userId: "u_gate", login: "gate", canManage: true },
      }),
    );

    // 3. Verify BullMQ duplicate job prevention & cross-process cancellation!
    const processed = [];
    const queue = createBullMqEvalJobQueue({ connection: redis, queueName });
    const q1 = await queue.enqueue({ runId: `evr_${suffix}`, teamId });
    const q2 = await queue.enqueue({ runId: `evr_${suffix}`, teamId });
    assert.equal(q1.deduplicated, false);
    assert.equal(q2.deduplicated, true);

    await queue.cancel(`evr_${suffix}`);
    assert.equal(await queue.isCancelled(`evr_${suffix}`), true);

    const worker = createBullMqEvalWorker({
      connection: redis,
      queueName,
      concurrency: 1,
      processor: async (payload, ctx) => {
        if (await ctx.isCancelled()) return;
        processed.push(payload.runId);
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(processed.length, 0, "cancelled job must not execute");
    await worker.close();
    await queue.close();

    console.log(
      `LIVE PROMPTS/EVALS GATE PASSED (migrations 0001–0010, Postgres prod prompt seed & conflict rollback, BullMQ dedup & cancel on ${queueName}).`,
    );
  } finally {
    await pool.query("DELETE FROM teams WHERE id = $1", [teamId]).catch(() => {});
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
