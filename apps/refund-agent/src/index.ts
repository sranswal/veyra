import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { loadRootEnv } from "@veyra/db";
import { createRefundAgentRuntime } from "./runtime.js";

async function main() {
  loadRootEnv({
    startDir: dirname(fileURLToPath(import.meta.url)),
    allowKeys: [
      "DATABASE_URL",
      "REFUND_AGENT_HOST",
      "REFUND_AGENT_PORT",
      "VEYRA_GATEWAY_URL",
      "VEYRA_REFUND_API_KEY",
      "VEYRA_REFUND_ROUTE",
      "VEYRA_REFUND_MODEL",
      "VEYRA_REFUND_TEAM_ID",
      "VEYRA_REFUND_PROMPT_NAME",
      "TOMATO_EVAL_ENABLED",
    ],
  });

  const host = process.env.REFUND_AGENT_HOST ?? "127.0.0.1";
  const port = Number(process.env.REFUND_AGENT_PORT ?? 3003);
  const gatewayBaseUrl = process.env.VEYRA_GATEWAY_URL ?? "http://127.0.0.1:3001";
  const gatewayApiKey = process.env.VEYRA_REFUND_API_KEY;
  const teamId = process.env.VEYRA_REFUND_TEAM_ID ?? "team_support";
  const isProduction = process.env.NODE_ENV === "production";
  if (!gatewayApiKey) {
    throw new Error("VEYRA_REFUND_API_KEY (scoped Veyra team key) is required.");
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (isProduction && !databaseUrl) {
    throw new Error("DATABASE_URL is required in production for refund-agent.");
  }
  const pool = databaseUrl ? new Pool({ connectionString: databaseUrl }) : null;

  const app = createRefundAgentRuntime({
    pool,
    teamId,
    ...(process.env.VEYRA_REFUND_PROMPT_NAME
      ? { promptName: process.env.VEYRA_REFUND_PROMPT_NAME }
      : {}),
    gatewayBaseUrl,
    gatewayApiKey,
    gatewayRouteKey: process.env.VEYRA_REFUND_ROUTE ?? "refunds",
    gatewayModel: process.env.VEYRA_REFUND_MODEL ?? "auto",
    isProduction,
    chaosHookAllowed: !isProduction && process.env.TOMATO_EVAL_ENABLED === "true",
    simulationMode: !isProduction,
  });

  const shutdown = async () => {
    await app.close();
    if (pool) await pool.end();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host, port });
  console.log(
    `Tomato refund-agent listening on http://${host}:${port} (gateway=${gatewayBaseUrl}, store=${pool ? "postgres" : "memory"}, promptRegistry=${pool ? "postgres" : "local-default"})`,
  );
}

void main();
