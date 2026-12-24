import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { createPgPromptEvalStore, loadRootEnv } from "@veyra/db";
import { createBullMqEvalWorker } from "./queue.js";
import { executeEvalRun } from "./runner.js";

/**
 * Independently executable production evaluation worker entrypoint.
 * Validates all required dependencies loudly — NEVER falls back to memory storage.
 */
export function startEvalRunnerWorkerFromEnv() {
  loadRootEnv({
    startDir: dirname(fileURLToPath(import.meta.url)),
    allowKeys: [
      "DATABASE_URL",
      "REDIS_URL",
      "VEYRA_GATEWAY_URL",
      "VEYRA_EVAL_RUNNER_API_KEY",
      "VEYRA_EVAL_ROUTE",
      "EVAL_RUNNER_CONCURRENCY",
    ],
  });

  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  const gatewayBaseUrl = process.env.VEYRA_GATEWAY_URL;
  const gatewayApiKey = process.env.VEYRA_EVAL_RUNNER_API_KEY;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for eval-runner worker.");
  if (!redisUrl) throw new Error("REDIS_URL is required for eval-runner worker.");
  if (!gatewayBaseUrl) throw new Error("VEYRA_GATEWAY_URL is required for eval-runner worker.");
  if (!gatewayApiKey) {
    throw new Error("VEYRA_EVAL_RUNNER_API_KEY (scoped eval_runner key) is required.");
  }

  const concurrency = Math.max(
    1,
    Math.min(8, Number(process.env.EVAL_RUNNER_CONCURRENCY ?? "2") || 2),
  );
  const pool = new Pool({ connectionString: databaseUrl });
  const store = createPgPromptEvalStore(pool);

  const handle = createBullMqEvalWorker({
    redisUrl,
    concurrency,
    processor: async (payload, ctx) => {
      await executeEvalRun(
        {
          store,
          gatewayBaseUrl,
          gatewayApiKey,
          gatewayRouteKey: process.env.VEYRA_EVAL_ROUTE ?? "refunds",
          concurrency,
          isCancelled: () => ctx.isCancelled(),
        },
        payload.runId,
      );
    },
  });

  const shutdown = async () => {
    await handle.close();
    await pool.end();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  console.log(
    `Veyra eval-runner worker listening (queue=veyra-eval-runs, concurrency=${concurrency}, gateway=${gatewayBaseUrl})`,
  );
  return { shutdown, worker: handle.worker };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1]
) {
  startEvalRunnerWorkerFromEnv();
}
