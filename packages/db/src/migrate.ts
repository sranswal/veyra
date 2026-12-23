import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { loadRootEnv } from "./env.js";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../migrations");

async function main() {
  loadRootEnv({ startDir: here, allowKeys: ["DATABASE_URL"] });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run migrations.");
  }

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    for (const file of files) {
      const sql = readFileSync(resolve(migrationsDir, file), "utf8");
      await pool.query(sql);
      console.log(`Applied migration ${file} successfully.`);
    }
  } finally {
    await pool.end();
  }
}

void main();
