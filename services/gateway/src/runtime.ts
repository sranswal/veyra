import type { ProviderId } from "@veyra/contracts";
import {
  createPgPromptEvalStore,
  createPgSemanticCacheStore,
  createPostgresRoutingStudioStore,
  type PromptEvalStore,
  type RoutingStudioStore,
  type SemanticCacheStore,
} from "@veyra/db";
import type { ProviderAdapter } from "@veyra/provider-adapters";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createPostgresBudgetLedger, type BudgetLedger } from "./accounting.js";
import { createPostgresKeyAuthenticator, type KeyAuthenticator } from "./auth.js";
import { createRedisCircuitBreaker, type CircuitBreaker } from "./breaker.js";
import { systemClock, type Clock } from "./clock.js";
import { createLocalHttpEmbeddingClient, type EmbeddingClient } from "./embedder.js";
import { createPostgresEvalTeamProvisioner, type EvalTeamProvisioner } from "./evalTeams.js";
import { createRedisRateLimiter, type RateLimiter } from "./rateLimiter.js";
import { buildGatewayServer } from "./server.js";
import type { NonBlockingTraceBuffer } from "./traceBuffer.js";

export interface GatewayRuntimeDeps {
  pool: Pick<Pool, "query" | "connect">;
  redis?: Redis;
  pepper: string;
  adapters: Partial<Record<ProviderId, ProviderAdapter>>;
  traceBuffer: NonBlockingTraceBuffer;
  evalEnabled: boolean;
  allowedModels: Array<{ provider: ProviderId; model: string }>;
  maxBodyBytes: number;
  requestTimeoutMs: number;
  firstEventTimeoutMs: number;
  idleTimeoutMs: number;
  /** Optional loopback local embedding server URL (never external!). */
  embedderUrl?: string | undefined;
  approvedFaqRoutes?: readonly string[] | undefined;
  clock?: Clock;
  /** Optional injectable boundaries for testing the real entrypoint composition cleanly. */
  overrides?: {
    authenticator?: KeyAuthenticator;
    circuitBreaker?: CircuitBreaker;
    rateLimiter?: RateLimiter;
    budgetLedger?: BudgetLedger;
    routingStudioStore?: RoutingStudioStore;
    promptEvalStore?: PromptEvalStore;
    semanticCacheStore?: SemanticCacheStore;
    embeddingClient?: EmbeddingClient;
    evalTeamProvisioner?: EvalTeamProvisioner;
  };
}

/**
 * Real testable gateway composition factory used directly by `services/gateway/src/index.ts`.
 * Wires `routeSnapshotProvider` to `routingStudioStore.getActiveRouteSnapshot(teamId, routeKey)`
 * so named routes resolve dynamically per request and never silently fall back to `default`.
 */
export function createGatewayRuntime(deps: GatewayRuntimeDeps) {
  const pool = deps.pool as Pool;
  const clock = deps.clock ?? systemClock;
  const routingStudioStore =
    deps.overrides?.routingStudioStore ?? createPostgresRoutingStudioStore(pool);
  const promptEvalStore =
    deps.overrides?.promptEvalStore ?? createPgPromptEvalStore(pool);
  const semanticCacheStore =
    deps.overrides?.semanticCacheStore ?? createPgSemanticCacheStore(pool);
  const embeddingClient =
    deps.overrides?.embeddingClient ??
    (deps.embedderUrl
      ? createLocalHttpEmbeddingClient({ baseUrl: deps.embedderUrl })
      : undefined);

  const authenticator =
    deps.overrides?.authenticator ?? createPostgresKeyAuthenticator(pool, deps.pepper);
  const circuitBreaker =
    deps.overrides?.circuitBreaker ??
    (deps.redis
      ? createRedisCircuitBreaker(deps.redis, clock)
      : (() => {
          throw new Error("Redis is required when circuitBreaker override is omitted.");
        })());
  const rateLimiter =
    deps.overrides?.rateLimiter ??
    (deps.redis
      ? createRedisRateLimiter(deps.redis)
      : (() => {
          throw new Error("Redis is required when rateLimiter override is omitted.");
        })());
  const budgetLedger =
    deps.overrides?.budgetLedger ?? createPostgresBudgetLedger(pool, clock);
  const evalTeamProvisioner =
    deps.overrides?.evalTeamProvisioner ??
    (deps.evalEnabled && deps.allowedModels.length > 0
      ? createPostgresEvalTeamProvisioner({
          pool,
          clock,
          pepper: deps.pepper,
          allowedModels: deps.allowedModels,
        })
      : undefined);

  return buildGatewayServer({
    authenticator,
    adapters: deps.adapters,
    traceBuffer: deps.traceBuffer,
    circuitBreaker,
    rateLimiter,
    budgetLedger,
    routeSnapshotProvider: (teamId, routeKey) =>
      routingStudioStore.getActiveRouteSnapshot(teamId, routeKey),
    semanticCacheStore,
    ...(embeddingClient ? { embeddingClient } : {}),
    ...(deps.approvedFaqRoutes ? { approvedFaqRoutes: deps.approvedFaqRoutes } : {}),
    resolvePromptSnapshot: async (teamId, promptName, version) => {
      const rec = await promptEvalStore.getPromptVersionByNumber(
        teamId,
        promptName,
        version,
      );
      return rec ? { contentDigest: rec.contentDigest } : null;
    },
    ...(evalTeamProvisioner ? { evalTeamProvisioner } : {}),
    clock,
    evalEnabled: deps.evalEnabled,
    maxBodyBytes: deps.maxBodyBytes,
    requestTimeoutMs: deps.requestTimeoutMs,
    firstEventTimeoutMs: deps.firstEventTimeoutMs,
    idleTimeoutMs: deps.idleTimeoutMs,
  });
}
