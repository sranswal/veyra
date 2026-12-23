import { hostname } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { createPostgresTraceStore, loadRootEnv } from "@veyra/db";
import { createRedisStreamQueue, TraceWorker } from "./worker.js";

async function main() {
  loadRootEnv({
    startDir: dirname(fileURLToPath(import.meta.url)),
    allowKeys: [
      "DATABASE_URL",
      "REDIS_URL",
      "TRACE_STREAM_KEY",
      "TRACE_CONSUMER_GROUP",
    ],
  });
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  if (!redisUrl) throw new Error("REDIS_URL is required.");

  const streamKey = process.env.TRACE_STREAM_KEY ?? "veyra:traces:v1";
  const groupName = process.env.TRACE_CONSUMER_GROUP ?? "veyra-trace-workers";
  const consumerName = `${hostname()}-${process.pid}`;

  const pool = new Pool({ connectionString: databaseUrl });
  const redis = new Redis(redisUrl);
  const store = createPostgresTraceStore(pool);
  const queue = createRedisStreamQueue(redis, streamKey, groupName, consumerName);
  const worker = new TraceWorker({ queue, store });

  const state = { stopping: false };
  const stop = () => {
    state.stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  await worker.init();
  console.log(
    `Veyra trace-worker started (stream=${streamKey}, group=${groupName}, consumer=${consumerName})`,
  );

  while (!state.stopping) {
    try {
      await worker.runBatch({ batchSize: 25, blockMs: 1000, reclaimIdleMs: 15_000 });
    } catch (err) {
      console.error(
        "trace-worker batch error:",
        err instanceof Error ? err.message : "unknown_error",
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  await redis.quit();
  await pool.end();
  console.log("Veyra trace-worker stopped cleanly.", worker.getStats());
}

void main();
