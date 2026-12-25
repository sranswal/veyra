import type { EvalModelTarget, ProviderId } from "@veyra/contracts";
import type { Pool } from "pg";
import { createControlPlaneRuntime } from "./runtime.js";
import type { GitHubOAuthConfig } from "./auth.js";

export interface ControlPlaneEnvConfig {
  databaseUrl: string;
  redisUrl?: string | undefined;
  host: string;
  port: number;
  isProduction: boolean;
  devAuthEnabled: boolean;
  devTeamSlug: string;
  keyPepper?: string | undefined;
  configuredProviders: readonly ProviderId[];
  evalModels: readonly EvalModelTarget[];
  evalQueuePrefix?: string | undefined;
  githubOAuth?: GitHubOAuthConfig | undefined;
}

export interface EvalQueueHandle {
  enqueue(payload: { runId: string; teamId: string }): Promise<{ jobId: string; deduplicated: boolean }>;
  cancel(runId: string): Promise<void>;
  close(): Promise<void>;
}

export interface BootstrapDeps {
  pool: Pick<Pool, "query" | "connect"> & { end?: () => Promise<void> };
  createEvalQueue?: (cfg: {
    redisUrl: string;
    prefix?: string;
  }) => EvalQueueHandle;
}

export function buildEvalModelsFromEnv(env: Record<string, string | undefined>): EvalModelTarget[] {
  const models: EvalModelTarget[] = [];
  if (env.OPENAI_MODEL && env.OPENAI_MODEL.trim()) {
    models.push({
      provider: "openai",
      model: env.OPENAI_MODEL.trim(),
      label: `OpenAI (${env.OPENAI_MODEL.trim()})`,
      pricingId: null,
    });
  }
  if (env.GROQ_MODEL && env.GROQ_MODEL.trim()) {
    models.push({
      provider: "groq",
      model: env.GROQ_MODEL.trim(),
      label: `Groq (${env.GROQ_MODEL.trim()})`,
      pricingId: null,
    });
  }
  return models;
}

/**
 * Shared bootstrap composition function called directly by `services/control-plane/src/index.ts`.
 * Tests can invoke both configured (with Redis BullMQ producer) and unconfigured (503) paths
 * by injecting only external clients.
 */
export function createControlPlaneBootstrap(
  cfg: ControlPlaneEnvConfig,
  deps: BootstrapDeps,
) {
  const evalQueue =
    cfg.redisUrl && deps.createEvalQueue
      ? deps.createEvalQueue({
          redisUrl: cfg.redisUrl,
          ...(cfg.evalQueuePrefix ? { prefix: cfg.evalQueuePrefix } : {}),
        })
      : null;

  const app = createControlPlaneRuntime({
    pool: deps.pool,
    isProduction: cfg.isProduction,
    devAuthEnabled: cfg.devAuthEnabled,
    devTeamSlug: cfg.devTeamSlug,
    keyPepper: cfg.keyPepper,
    configuredProviders: cfg.configuredProviders,
    evalModels: cfg.evalModels,
    ...(evalQueue
      ? {
          onEnqueueEvalRun: async (payload) => {
            await evalQueue.enqueue(payload);
          },
          onCancelEvalRun: (runId) => evalQueue.cancel(runId),
        }
      : {}),
    githubOAuth: cfg.githubOAuth,
  });

  const close = async () => {
    await app.close();
    if (evalQueue) await evalQueue.close();
    if (deps.pool.end) await deps.pool.end();
  };

  return { app, evalQueue, close };
}
