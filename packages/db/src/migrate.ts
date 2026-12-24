import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { loadRootEnv } from "./env.js";
import { loadMigrationFiles, runMigrations } from "./migrationRunner.js";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");

async function main() {
  loadRootEnv({ startDir: here, allowKeys: ["DATABASE_URL"] });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run migrations.");
  }

  const migrations = loadMigrationFiles(migrationsDir);
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    const result = await runMigrations(client, migrations);
    console.log(
      `Migrations complete: applied=[${result.applied.join(",")}] baselined=[${result.baselined.join(",")}] skipped=[${result.skipped.join(",")}]`,
    );
  } finally {
    client.release();
    await pool.end();
  }
}

void main();
