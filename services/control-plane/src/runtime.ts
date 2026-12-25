import type {
  EvalModelTarget,
  ProviderId,
  RedactionDemoResponse,
  RedactionDemoSample,
  RouteCandidateEvidenceInput,
} from "@veyra/contracts";
import {
  createPgPromptEvalStore,
  createPgSemanticCacheStore,
  createPostgresOverviewStore,
  createPostgresRoutingStudioStore,
  createPostgresTeamAdminStore,
  createPostgresTraceStore,
  type OverviewStore,
  type PromptEvalStore,
  type RoutingStudioStore,
  type SemanticCacheStore,
  type TeamAdminStore,
  type TeamRecord,
  type TraceStore,
} from "@veyra/db";
import type { Pool } from "pg";
import { createPostgresSessionStore, type GitHubOAuthConfig } from "./auth.js";
import {
  buildControlPlaneServer,
  createLoopbackDevSessionResolver,
} from "./server.js";

export interface ControlPlaneRuntimeDeps {
  pool: Pick<Pool, "query" | "connect">;
  isProduction: boolean;
  devAuthEnabled: boolean;
  devTeamSlug: string;
  keyPepper?: string | undefined;
  configuredProviders: readonly ProviderId[];
  githubOAuth?: GitHubOAuthConfig | undefined;
  redactionDemoSamples?: readonly RedactionDemoSample[] | undefined;
  runRedactionDemo?: ((sampleId: string) => RedactionDemoResponse | null) | undefined;
  evalModels?: readonly EvalModelTarget[] | undefined;
  onEnqueueEvalRun?: ((payload: { runId: string; teamId: string }) => Promise<void>) | undefined;
  onCancelEvalRun?: ((runId: string) => Promise<void>) | undefined;
  /** Injectable store overrides for testing real entrypoint composition cleanly. */
  stores?: {
    store?: TraceStore;
    overviewStore?: OverviewStore;
    teamAdminStore?: TeamAdminStore;
    routingStudioStore?: RoutingStudioStore;
    promptEvalStore?: PromptEvalStore;
    semanticCacheStore?: SemanticCacheStore;
  };
}

/**
 * Queries real active price revisions from PostgreSQL for catalog metadata.
 * NEVER fabricates prices, TTFT, or quality scores; NEVER exposes provider credentials.
 */
async function loadCatalogFromPool(
  pool: Pick<Pool, "query">,
  configuredProviders: readonly ProviderId[],
): Promise<RouteCandidateEvidenceInput[]> {
  if (configuredProviders.length === 0) return [];
  const res = await pool.query<{
    id: string;
    provider: ProviderId;
    model: string;
    prompt_micro_inr_per_1k: number;
    completion_micro_inr_per_1k: number;
    fx_revision: string;
  }>(
    `SELECT DISTINCT ON (provider, model)
            id, provider, model, prompt_micro_inr_per_1k, completion_micro_inr_per_1k, fx_revision
     FROM price_revisions
     WHERE provider = ANY($1::text[]) AND effective_from <= now()
     ORDER BY provider, model, effective_from DESC`,
    [configuredProviders],
  );
  return res.rows.map((r, idx) => ({
    provider: r.provider,
    model: r.model,
    enabled: true,
    priority: idx,
    promptMicroInrPer1k: r.prompt_micro_inr_per_1k,
    completionMicroInrPer1k: r.completion_micro_inr_per_1k,
    priceRevisionId: r.id,
    fxRevision: r.fx_revision,
  }));
}

/**
 * Real testable composition factory used directly by `services/control-plane/src/index.ts`.
 * Wires `routingStudioStore`, approved price catalog, and configured provider IDs without
 * provider credentials. Chaos remains strictly disabled outside isolated simulation.
 */
export function createControlPlaneRuntime(deps: ControlPlaneRuntimeDeps) {
  const pool = deps.pool as Pool;
  const store = deps.stores?.store ?? createPostgresTraceStore(pool);
  const overviewStore = deps.stores?.overviewStore ?? createPostgresOverviewStore(pool);
  const routingStudioStore =
    deps.stores?.routingStudioStore ?? createPostgresRoutingStudioStore(pool);
  const promptEvalStore =
    deps.stores?.promptEvalStore ?? createPgPromptEvalStore(pool);
  const semanticCacheStore =
    deps.stores?.semanticCacheStore ?? createPgSemanticCacheStore(pool);
  const teamAdminStore =
    deps.stores?.teamAdminStore ??
    (deps.keyPepper && deps.keyPepper.length >= 16
      ? createPostgresTeamAdminStore(pool, deps.keyPepper)
      : undefined);

  const sessionStore = createPostgresSessionStore({
    pool,
    environment: deps.isProduction ? "Production" : "Local",
  });

  const lookupTeamBySlug = async (slug: string): Promise<TeamRecord | null> => {
    const res = await pool.query<TeamRecord>(
      `SELECT id, slug, name, environment FROM teams WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    return res.rows[0] ?? null;
  };

  const listAllTeams = async (): Promise<TeamRecord[]> => {
    const res = await pool.query<TeamRecord>(
      `SELECT id, slug, name, environment FROM teams ORDER BY name ASC`,
    );
    return res.rows;
  };

  const sessionResolver = createLoopbackDevSessionResolver({
    enabled: deps.devAuthEnabled,
    isProduction: deps.isProduction,
    lookupTeamBySlug,
    defaultSlug: deps.devTeamSlug,
  });

  return buildControlPlaneServer({
    store,
    overviewStore,
    routingStudioStore,
    promptEvalStore,
    semanticCacheStore,
    ...(deps.evalModels ? { evalModels: deps.evalModels } : {}),
    ...(deps.onEnqueueEvalRun ? { onEnqueueEvalRun: deps.onEnqueueEvalRun } : {}),
    ...(deps.onCancelEvalRun ? { onCancelEvalRun: deps.onCancelEvalRun } : {}),
    getRouteCatalog: () => loadCatalogFromPool(pool, deps.configuredProviders),
    configuredProviders: deps.configuredProviders,
    ...(teamAdminStore ? { teamAdminStore } : {}),
    ...(deps.redactionDemoSamples ? { redactionDemoSamples: deps.redactionDemoSamples } : {}),
    ...(deps.runRedactionDemo ? { runRedactionDemo: deps.runRedactionDemo } : {}),
    sessionStore,
    sessionResolver,
    listAllTeams,
    lookupTeamBySlug,
    ...(deps.githubOAuth ? { githubOAuth: deps.githubOAuth } : {}),
    isProduction: deps.isProduction,
    environmentLabel: deps.isProduction ? "Production" : "Local",
    isSimulated: false,
  });
}
