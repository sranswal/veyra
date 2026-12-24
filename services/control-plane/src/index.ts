import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { ProviderId } from "@veyra/contracts";
import { loadRootEnv } from "@veyra/db";
import { createControlPlaneRuntime } from "./runtime.js";

async function main() {
  loadRootEnv({
    startDir: dirname(fileURLToPath(import.meta.url)),
    allowKeys: [
      "DATABASE_URL",
      "CONTROL_PLANE_HOST",
      "CONTROL_PLANE_PORT",
      "CONTROL_PLANE_DEV_AUTH_ENABLED",
      "CONTROL_PLANE_DEV_TEAM_SLUG",
      "VEYRA_KEY_PEPPER",
      "OPENAI_MODEL",
      "GROQ_MODEL",
      "CONFIGURED_PROVIDERS",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "GITHUB_OAUTH_REDIRECT_URI",
    ],
  });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");

  const host = process.env.CONTROL_PLANE_HOST ?? "127.0.0.1";
  const port = Number(process.env.CONTROL_PLANE_PORT ?? 3002);
  const devAuthEnabled = process.env.CONTROL_PLANE_DEV_AUTH_ENABLED === "true";
  const devTeamSlug = process.env.CONTROL_PLANE_DEV_TEAM_SLUG ?? "support";
  const isProduction = process.env.NODE_ENV === "production";

  // Infer configured provider IDs ONLY (never send provider API keys to control-plane!).
  const configuredProviders: ProviderId[] = [];
  if (process.env.CONFIGURED_PROVIDERS) {
    for (const raw of process.env.CONFIGURED_PROVIDERS.split(",")) {
      const p = raw.trim().toLowerCase();
      if (p === "openai" || p === "groq") configuredProviders.push(p);
    }
  } else {
    if (process.env.OPENAI_MODEL) configuredProviders.push("openai");
    if (process.env.GROQ_MODEL) configuredProviders.push("groq");
  }

  const githubOAuth =
    process.env.GITHUB_CLIENT_ID &&
    process.env.GITHUB_CLIENT_SECRET &&
    process.env.GITHUB_OAUTH_REDIRECT_URI
      ? {
          clientId: process.env.GITHUB_CLIENT_ID,
          clientSecret: process.env.GITHUB_CLIENT_SECRET,
          redirectUri: process.env.GITHUB_OAUTH_REDIRECT_URI,
        }
      : undefined;

  const pool = new Pool({ connectionString: databaseUrl });
  const app = createControlPlaneRuntime({
    pool,
    isProduction,
    devAuthEnabled,
    devTeamSlug,
    keyPepper: process.env.VEYRA_KEY_PEPPER,
    configuredProviders,
    githubOAuth,
  });

  const shutdown = async () => {
    await app.close();
    await pool.end();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host, port });
  console.log(
    `Veyra control-plane listening on http://${host}:${port} (devAuth=${devAuthEnabled && !isProduction ? `loopback:${devTeamSlug}` : "disabled"}, githubOAuth=${Boolean(githubOAuth)}, providers=${configuredProviders.join(",") || "none"})`,
  );
}

void main();
