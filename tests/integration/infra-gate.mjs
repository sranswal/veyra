/**
 * Repeatable infrastructure integration gate for Milestones 02.1–03B.
 * Deferred until Docker Desktop or isolated PostgreSQL (pgvector) + Redis 7+ instances exist.
 *
 * Refuses to run against non-test/shared resources:
 *   VEYRA_TEST_DATABASE_URL (parsed database name must match /(^|_)(test|ci|isolated)($|_)/i)
 *   VEYRA_TEST_REDIS_URL
 *
 * Isolates provisioned test keys in a unique temp directory (VEYRA_SECRETS_FILE) so
 * workspace .secrets/local-keys.json is never touched.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const testDbUrl = process.env.VEYRA_TEST_DATABASE_URL?.trim();
const testRedisUrl = process.env.VEYRA_TEST_REDIS_URL?.trim();

if (!testDbUrl || !testRedisUrl) {
  console.log(
    "SKIPPED infrastructure gate: set VEYRA_TEST_DATABASE_URL and VEYRA_TEST_REDIS_URL to isolated test instances (requires PostgreSQL with pgvector + Redis 7+).",
  );
  process.exit(0);
}

const parsedDb = new URL(testDbUrl);
const dbName = parsedDb.pathname.replace(/^\//, "");
if (!/(^|[-_])(test|ci|isolated)($|[-_])/i.test(dbName)) {
  console.error(
    `REFUSED: parsed database name "${dbName}" is not an isolated test database (expected token: test, ci, or isolated).`,
  );
  process.exit(1);
}

const root = resolve(process.cwd());
const tempDir = mkdtempSync(join(tmpdir(), "veyra-infra-gate-"));
const secretsFile = join(tempDir, "test-keys.json");
const pepper = randomBytes(24).toString("hex");
const env = {
  ...process.env,
  DATABASE_URL: testDbUrl,
  REDIS_URL: testRedisUrl,
  VEYRA_KEY_PEPPER: pepper,
  VEYRA_SECRETS_FILE: secretsFile,
  OPENAI_MODEL: "synthetic-openai-test",
  GROQ_MODEL: "synthetic-groq-test",
  TRACE_STREAM_KEY: `veyra:traces:test:${Date.now()}`,
  TRACE_CONSUMER_GROUP: `veyra-workers-test-${Date.now()}`,
};

const migrateScript = resolve(root, "packages/db/dist/migrate.js");
const provisionScript = resolve(root, "packages/db/dist/cli/provision.js");
if (!existsSync(migrateScript) || !existsSync(provisionScript)) {
  rmSync(tempDir, { recursive: true, force: true });
  console.error("Run workspace build first before running tests/integration/infra-gate.mjs.");
  process.exit(1);
}

try {
  console.log("[infra-gate] 1/3 Running migrations twice (0001, 0002, 0003 idempotency)...");
  execFileSync(process.execPath, [migrateScript], { env, stdio: "inherit" });
  execFileSync(process.execPath, [migrateScript], { env, stdio: "inherit" });

  console.log("[infra-gate] 2/3 Running isolated provisioning twice & rotating support key...");
  execFileSync(process.execPath, [provisionScript], { env, stdio: "inherit" });
  const firstKeys = JSON.parse(readFileSync(secretsFile, "utf8"));
  execFileSync(process.execPath, [provisionScript], { env, stdio: "inherit" });
  const secondKeys = JSON.parse(readFileSync(secretsFile, "utf8"));
  if (firstKeys.keys.support.apiKey !== secondKeys.keys.support.apiKey) {
    throw new Error("Provisioning was not idempotent: support key changed on second run.");
  }
  execFileSync(process.execPath, [provisionScript, "--rotate", "support"], {
    env,
    stdio: "inherit",
  });
  const rotatedKeys = JSON.parse(readFileSync(secretsFile, "utf8"));
  if (rotatedKeys.keys.payments.apiKey !== firstKeys.keys.payments.apiKey) {
    throw new Error("Rotating support key unexpectedly modified payments key.");
  }
  if (rotatedKeys.keys.support.apiKey === firstKeys.keys.support.apiKey) {
    throw new Error("Rotating support key did not issue a new key.");
  }

  console.log("[infra-gate] 3/3 Database migration & isolated key lifecycle checks PASSED.");
  console.log(
    "DEFERRED CHECKS (run once Docker/Redis/Postgres services are started): " +
      "live stopped-worker recovery, pending XAUTOCLAIM reclaim, cross-team 404 via control-plane, " +
      "multi-process Redis Lua RPM & circuit breaker races, and concurrent Postgres budget reservation races.",
  );
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
