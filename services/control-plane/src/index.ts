import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { createPostgresTraceStore, loadRootEnv, type TeamRecord } from "@veyra/db";
import {
  buildControlPlaneServer,
  createLoopbackDevSessionResolver,
} from "./server.js";

async function main() {
  loadRootEnv({
    startDir: dirname(fileURLToPath(import.meta.url)),
    allowKeys: [
      "DATABASE_URL",
      "CONTROL_PLANE_HOST",
      "CONTROL_PLANE_PORT",
      "CONTROL_PLANE_DEV_AUTH_ENABLED",
      "CONTROL_PLANE_DEV_TEAM_SLUG",
    ],
  });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");

  const host = process.env.CONTROL_PLANE_HOST ?? "127.0.0.1";
  const port = Number(process.env.CONTROL_PLANE_PORT ?? 3002);
  const devAuthEnabled = process.env.CONTROL_PLANE_DEV_AUTH_ENABLED === "true";
  const devTeamSlug = process.env.CONTROL_PLANE_DEV_TEAM_SLUG ?? "support";
  const isProduction = process.env.NODE_ENV === "production";

  const pool = new Pool({ connectionString: databaseUrl });
  const store = createPostgresTraceStore(pool);

  const lookupTeamBySlug = async (slug: string): Promise<TeamRecord | null> => {
    const res = await pool.query<{
      id: string;
      slug: string;
      name: string;
      environment: string;
    }>(
      `SELECT id, slug, name, environment FROM teams WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    return res.rows[0] ?? null;
  };

  const sessionResolver = createLoopbackDevSessionResolver({
    enabled: devAuthEnabled,
    isProduction,
    lookupTeamBySlug,
    defaultSlug: devTeamSlug,
  });

  const app = buildControlPlaneServer({ store, sessionResolver });

  const shutdown = async () => {
    await app.close();
    await pool.end();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host, port });
  console.log(
    `Veyra control-plane listening on http://${host}:${port} (devAuth=${devAuthEnabled && !isProduction ? `loopback:${devTeamSlug}` : "disabled"})`,
  );
}

void main();
