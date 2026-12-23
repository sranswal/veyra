import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { Redis } from "ioredis";
import type { ProviderId } from "@veyra/contracts";
import { loadRootEnv, type AllowedModelEntry } from "@veyra/db";
import {
  createGroqAdapter,
  createOpenAiAdapter,
  type ProviderAdapter,
} from "@veyra/provider-adapters";
import { createPostgresBudgetLedger } from "./accounting.js";
import { createPostgresKeyAuthenticator } from "./auth.js";
import { createRedisCircuitBreaker } from "./breaker.js";
import { systemClock } from "./clock.js";
import { createPostgresEvalTeamProvisioner } from "./evalTeams.js";
import { createRedisRateLimiter } from "./rateLimiter.js";
import { buildGatewayServer } from "./server.js";
import {
  createRedisStreamPublisher,
  NonBlockingTraceBuffer,
} from "./traceBuffer.js";

async function main() {
  loadRootEnv({
    startDir: dirname(fileURLToPath(import.meta.url)),
    allowKeys: [
      "DATABASE_URL",
      "REDIS_URL",
      "VEYRA_KEY_PEPPER",
      "GATEWAY_HOST",
      "GATEWAY_PORT",
      "TRACE_STREAM_KEY",
      "TRACE_BUFFER_CAPACITY",
      "GATEWAY_MAX_BODY_BYTES",
      "GATEWAY_REQUEST_TIMEOUT_MS",
      "GATEWAY_FIRST_EVENT_TIMEOUT_MS",
      "GATEWAY_IDLE_TIMEOUT_MS",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_MODEL",
      "GROQ_API_KEY",
      "GROQ_BASE_URL",
      "GROQ_MODEL",
      "TOMATO_EVAL_ENABLED",
    ],
  });

  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  const pepper = process.env.VEYRA_KEY_PEPPER;
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  if (!redisUrl) throw new Error("REDIS_URL is required.");
  if (!pepper || pepper.length < 16) {
    throw new Error("VEYRA_KEY_PEPPER (min 16 chars) is required.");
  }

  const host = process.env.GATEWAY_HOST ?? "127.0.0.1";
  const port = Number(process.env.GATEWAY_PORT ?? 3001);
  const streamKey = process.env.TRACE_STREAM_KEY ?? "veyra:traces:v1";
  const bufferCapacity = Number(process.env.TRACE_BUFFER_CAPACITY ?? 256);
  const maxBodyBytes = Number(process.env.GATEWAY_MAX_BODY_BYTES ?? 262_144);
  const requestTimeoutMs = Number(
    process.env.GATEWAY_REQUEST_TIMEOUT_MS ?? 30_000,
  );
  const firstEventTimeoutMs = Number(
    process.env.GATEWAY_FIRST_EVENT_TIMEOUT_MS ?? 5_000,
  );
  const idleTimeoutMs = Number(process.env.GATEWAY_IDLE_TIMEOUT_MS ?? 10_000);
  const evalEnabled = process.env.TOMATO_EVAL_ENABLED === "true";

  const adapters: Partial<Record<ProviderId, ProviderAdapter>> = {};
  const allowedModels: AllowedModelEntry[] = [];
  if (process.env.OPENAI_API_KEY) {
    adapters.openai = createOpenAiAdapter({
      apiKey: process.env.OPENAI_API_KEY,
      ...(process.env.OPENAI_BASE_URL
        ? { baseUrl: process.env.OPENAI_BASE_URL }
        : {}),
    });
    if (process.env.OPENAI_MODEL) {
      allowedModels.push({ provider: "openai", model: process.env.OPENAI_MODEL });
    }
  }
  if (process.env.GROQ_API_KEY) {
    adapters.groq = createGroqAdapter({
      apiKey: process.env.GROQ_API_KEY,
      ...(process.env.GROQ_BASE_URL
        ? { baseUrl: process.env.GROQ_BASE_URL }
        : {}),
    });
    if (process.env.GROQ_MODEL) {
      allowedModels.push({ provider: "groq", model: process.env.GROQ_MODEL });
    }
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });

  const traceBuffer = new NonBlockingTraceBuffer({
    capacity: bufferCapacity,
    publisher: createRedisStreamPublisher(redis, streamKey),
  });

  // Production runtime ALWAYS uses atomic Redis + PostgreSQL adapters (zero silent memory fallback).
  const circuitBreaker = createRedisCircuitBreaker(redis, systemClock);
  const rateLimiter = createRedisRateLimiter(redis);
  const budgetLedger = createPostgresBudgetLedger(pool, systemClock);
  const evalTeamProvisioner =
    evalEnabled && allowedModels.length > 0
      ? createPostgresEvalTeamProvisioner({
          pool,
          clock: systemClock,
          pepper,
          allowedModels,
        })
      : undefined;

  const app = buildGatewayServer({
    authenticator: createPostgresKeyAuthenticator(pool, pepper),
    adapters,
    traceBuffer,
    circuitBreaker,
    rateLimiter,
    budgetLedger,
    ...(evalTeamProvisioner ? { evalTeamProvisioner } : {}),
    clock: systemClock,
    evalEnabled,
    maxBodyBytes,
    requestTimeoutMs,
    firstEventTimeoutMs,
    idleTimeoutMs,
  });

  const shutdown = async () => {
    await app.close();
    await traceBuffer.flush();
    await redis.quit();
    await pool.end();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host, port });
  console.log(
    `Veyra gateway listening on http://${host}:${port} (providers=${Object.keys(adapters).join(",") || "none"}, evalHooks=${evalEnabled})`,
  );
}

void main();
