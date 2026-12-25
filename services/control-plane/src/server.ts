import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  normalizeProviderId,
  planRouteWithEvidence,
  type ActivityOutcomeFilter,
  type ChaosExperimentResponse,
  type ChaosScenarioId,
  type EvalDatasetCase,
  type EvalModelTarget,
  type ProviderId,
  type PromptVariableDef,
  type RedactionDemoResponse,
  type RedactionDemoSample,
  type RouteCandidateEvidenceInput,
  type RouteDeploymentConfig,
  type RoutePreviewProfile,
  type RoutePreviewResponse,
  type RouteStudioDetailResponse,
  type RoutingPolicyId,
  type TraceRecord,
  type WorkspaceSession,
} from "@veyra/contracts";
import type {
  OverviewStore,
  PromptEvalStore,
  RoutingStudioStore,
  SemanticCacheStore,
  TeamAdminStore,
  TeamRecord,
  TraceStore,
} from "@veyra/db";
import { PromptEvalError, TeamAdminError } from "@veyra/db";
import {
  deriveCapabilities,
  extractSessionToken,
  formatSessionCookie,
  SESSION_COOKIE_NAME,
  type GitHubOAuthConfig,
  type SessionStore,
  type StoredUserProfile,
} from "./auth.js";

export interface SessionResolver {
  resolve(request: FastifyRequest): Promise<TeamRecord | null>;
}

export interface SimulationPersona {
  id: string;
  label: string;
  description: string;
  user: StoredUserProfile;
}

export interface ChaosRunnerBridge {
  runExperiment(input: {
    sessionId: string;
    teamSlug: string;
    routeKey: string;
    scenario: ChaosScenarioId;
    policy: RoutingPolicyId;
    deployments: readonly RouteDeploymentConfig[];
    profile: RoutePreviewProfile;
  }): Promise<ChaosExperimentResponse>;
  resetSession(sessionId: string): Promise<{ clearedTraces: number }>;
  getSessionTrace(sessionId: string, traceId: string): Promise<TraceRecord | null>;
}

export interface ControlPlaneDeps {
  store: TraceStore;
  overviewStore?: OverviewStore;
  teamAdminStore?: TeamAdminStore;
  routingStudioStore?: RoutingStudioStore;
  promptEvalStore?: PromptEvalStore;
  semanticCacheStore?: SemanticCacheStore;
  /** Optional hook invoked when a new evaluation run is queued (wires BullMQ or local queue). */
  onEnqueueEvalRun?: (payload: { runId: string; teamId: string }) => Promise<void>;
  /** Optional cooperative cancel hook for queued/running evaluations. */
  onCancelEvalRun?: (runId: string) => Promise<void>;
  /** Explicit configured model deployments available for Evaluation Studio comparisons. */
  evalModels?: readonly EvalModelTarget[];
  /** Optional provider catalog with real pricing/TTFT/quality metadata (never fabricated). */
  getRouteCatalog?: () => Promise<RouteCandidateEvidenceInput[]>;
  configuredProviders?: readonly ProviderId[];
  /** Explicitly enables Chaos Playground ONLY when a loopback synthetic runner is injected. */
  chaosRunner?: ChaosRunnerBridge;
  /** Built-in synthetic redaction demo powered by the real gateway redactPayload function. */
  redactionDemoSamples?: readonly RedactionDemoSample[];
  runRedactionDemo?: (sampleId: string) => RedactionDemoResponse | null;
  sessionStore?: SessionStore;
  /** Legacy loopback dev resolver retained for backward compatibility and tests. */
  sessionResolver?: SessionResolver;
  /** Full list of teams visible to workspace operators/aggregate viewers. */
  listAllTeams?: () => Promise<TeamRecord[]>;
  lookupTeamBySlug?: (slug: string) => Promise<TeamRecord | null>;
  /** Optional GitHub OAuth configuration (disabled when absent). */
  githubOAuth?: GitHubOAuthConfig;
  /** Explicitly enables local simulation persona switching (MUST stay false in production). */
  simulationAuthEnabled?: boolean;
  simulationPersonas?: readonly SimulationPersona[];
  /** Explicit environment label surfaced in API responses. */
  environmentLabel?: WorkspaceSession["environment"];
  isSimulated?: boolean;
  isProduction?: boolean;
  /** Optional callback returning current dropped trace event count from pipeline stats. */
  getDroppedEventCount?: () => number;
}

const VALID_OUTCOMES = new Set<ActivityOutcomeFilter>([
  "all",
  "delivered_direct",
  "recovered_fallback",
  "failed_interrupted",
  "blocked_topic",
  "schema_repaired",
  "schema_failed",
]);

const MAX_INTERVAL_MS = 31 * 24 * 60 * 60 * 1000;

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1"
  );
}

/**
 * Local-only dev session resolver mapped strictly server-side to a seeded team.
 * Disabled when NODE_ENV=production or devAuthEnabled=false.
 * NEVER reads team IDs from browser headers, query strings or request bodies.
 */
export function createLoopbackDevSessionResolver(options: {
  enabled: boolean;
  isProduction: boolean;
  lookupTeamBySlug: (slug: string) => Promise<TeamRecord | null>;
  defaultSlug: string;
}): SessionResolver {
  return {
    async resolve(request: FastifyRequest): Promise<TeamRecord | null> {
      if (!options.enabled || options.isProduction) {
        return null;
      }
      if (!isLoopbackAddress(request.ip)) {
        return null;
      }
      return options.lookupTeamBySlug(options.defaultSlug);
    },
  };
}

function parseAbsoluteInterval(query: {
  from?: string;
  to?: string;
}):
  | { ok: true; fromIso: string; toIso: string }
  | { ok: false; message: string } {
  const nowMs = Date.now();
  const toMs = query.to ? Date.parse(query.to) : nowMs;
  const fromMs = query.from ? Date.parse(query.from) : toMs - 60 * 60 * 1000;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return { ok: false, message: "Interval parameters from and to must be valid ISO timestamps." };
  }
  if (fromMs >= toMs) {
    return { ok: false, message: "Interval start (from) must be strictly earlier than end (to)." };
  }
  if (toMs - fromMs > MAX_INTERVAL_MS) {
    return { ok: false, message: "Requested interval exceeds the 31-day maximum window." };
  }
  return {
    ok: true,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
  };
}

export function buildControlPlaneServer(deps: ControlPlaneDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  const isProduction = deps.isProduction ?? process.env.NODE_ENV === "production";
  const simulationAuthEnabled = Boolean(deps.simulationAuthEnabled && !isProduction);
  const envLabel = deps.environmentLabel ?? (deps.isSimulated ? "Sandbox" : "Local");
  const secureCookie = isProduction;

  const resolveWorkspaceSession = async (
    request: FastifyRequest,
  ): Promise<WorkspaceSession | null> => {
    if (deps.sessionStore) {
      const token = extractSessionToken(request);
      if (token) {
        const session = await deps.sessionStore.getSession(token);
        if (session) return session;
      }
    }
    if (deps.sessionResolver) {
      const team = await deps.sessionResolver.resolve(request);
      if (team) {
        return {
          userId: `dev_${team.id}`,
          login: "loopback-dev",
          displayName: "Local Dev",
          role: "team_engineer",
          authSource: "loopback_dev",
          environment: envLabel,
          isSimulated: Boolean(deps.isSimulated),
          capabilities: deriveCapabilities("team_engineer"),
          teams: [
            {
              id: team.id,
              slug: team.slug,
              name: team.name,
              environment: team.environment,
              role: "team_engineer",
            },
          ],
        };
      }
    }
    return null;
  };

  const resolveAuthorizedTeams = async (
    session: WorkspaceSession,
  ): Promise<TeamRecord[]> => {
    if (session.capabilities.canViewAllTeams && deps.listAllTeams) {
      return deps.listAllTeams();
    }
    return session.teams.map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      environment: t.environment,
    }));
  };

  /**
   * Same-origin CSRF guard for cookie-authenticated mutations.
   * Rejects cross-origin browser requests carrying an Origin or Referer from another host.
   */
  const verifySameOriginMutation = (request: FastifyRequest): boolean => {
    const host = request.headers.host;
    const origin = request.headers.origin;
    if (origin && host) {
      try {
        if (new URL(origin).host !== host) return false;
      } catch {
        return false;
      }
    }
    const referer = request.headers.referer;
    if (!origin && referer && host) {
      try {
        if (new URL(referer).host !== host) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  app.get("/healthz", () => ({
    status: "ok",
    service: "control-plane",
    simulationAuthEnabled,
    githubOAuthEnabled: Boolean(deps.githubOAuth),
  }));

  app.get("/api/auth/me", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: {
          message: "Not authenticated.",
          type: "authentication_error",
          code: "unauthorized",
        },
      });
    }
    return reply.code(200).send(session);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    if (deps.sessionStore) {
      const token = extractSessionToken(request);
      if (token) {
        await deps.sessionStore.revokeSession(token);
      }
    }
    reply.header(
      "set-cookie",
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie ? "; Secure" : ""}`,
    );
    return reply.code(200).send({ ok: true });
  });

  // Explicit loopback-only simulation persona switcher (disabled in production!).
  app.get("/api/auth/simulation/personas", (_request, reply) => {
    if (!simulationAuthEnabled) {
      return reply.code(404).send({
        error: {
          message: "Simulation authentication is disabled.",
          type: "not_found_error",
          code: "simulation_auth_disabled",
        },
      });
    }
    return reply.code(200).send({
      personas: (deps.simulationPersonas ?? []).map((p) => ({
        id: p.id,
        label: p.label,
        description: p.description,
        role: p.user.globalRole !== "unassigned"
          ? p.user.globalRole
          : p.user.memberships[0]?.role ?? "unassigned",
      })),
    });
  });

  app.post<{ Body: { personaId?: string } }>(
    "/api/auth/session/select",
    async (request, reply) => {
      if (!simulationAuthEnabled || !deps.sessionStore) {
        return reply.code(404).send({
          error: {
            message: "Simulation authentication is disabled.",
            type: "not_found_error",
            code: "simulation_auth_disabled",
          },
        });
      }
      if (!isLoopbackAddress(request.ip)) {
        return reply.code(403).send({
          error: {
            message: "Simulation login is restricted to loopback addresses.",
            type: "permission_error",
            code: "forbidden",
          },
        });
      }
      const bodyObj = request.body as { personaId?: string } | undefined;
      const personaId = bodyObj?.personaId;
      const persona = (deps.simulationPersonas ?? []).find((p) => p.id === personaId);
      if (!persona) {
        return reply.code(400).send({
          error: {
            message: "Unknown simulation persona.",
            type: "invalid_request_error",
            code: "invalid_persona",
          },
        });
      }
      const existingToken = extractSessionToken(request);
      if (existingToken) {
        await deps.sessionStore.revokeSession(existingToken);
      }
      const { rawToken, session } = await deps.sessionStore.createSession(
        persona.user,
        "simulation",
      );
      reply.header("set-cookie", formatSessionCookie(rawToken, { secure: secureCookie }));
      return reply.code(200).send(session);
    },
  );

  // GitHub OAuth flow behind explicit configuration.
  app.get<{ Querystring: { redirect?: string } }>(
    "/api/auth/github/start",
    async (request, reply) => {
      if (!deps.githubOAuth || !deps.sessionStore) {
        return reply.code(404).send({
          error: {
            message: "GitHub OAuth is not configured on this deployment.",
            type: "not_found_error",
            code: "oauth_disabled",
          },
        });
      }
      const redirectTo = request.query.redirect ?? "/overview";
      const state = await deps.sessionStore.createOAuthState(redirectTo);
      const authorizeBase =
        deps.githubOAuth.authorizeUrl ?? "https://github.com/login/oauth/authorize";
      const url = new URL(authorizeBase);
      url.searchParams.set("client_id", deps.githubOAuth.clientId);
      url.searchParams.set("redirect_uri", deps.githubOAuth.redirectUri);
      url.searchParams.set("state", state);
      url.searchParams.set("scope", "read:user");
      return reply.redirect(url.toString());
    },
  );

  app.get<{ Querystring: { code?: string; state?: string } }>(
    "/api/auth/github/callback",
    async (request, reply) => {
      if (!deps.githubOAuth || !deps.sessionStore) {
        return reply.code(404).send({
          error: {
            message: "GitHub OAuth is not configured.",
            type: "not_found_error",
            code: "oauth_disabled",
          },
        });
      }
      const { code, state } = request.query;
      if (!code || !state) {
        return reply.code(400).send({
          error: {
            message: "Missing OAuth code or state parameter.",
            type: "invalid_request_error",
            code: "oauth_invalid_callback",
          },
        });
      }
      const stateCheck = await deps.sessionStore.consumeOAuthState(state);
      if (!stateCheck.valid) {
        return reply.code(400).send({
          error: {
            message: "Invalid or expired OAuth state.",
            type: "invalid_request_error",
            code: "oauth_invalid_state",
          },
        });
      }

      const fetchImpl = deps.githubOAuth.fetchImpl ?? fetch;
      const tokenUrl =
        deps.githubOAuth.tokenUrl ?? "https://github.com/login/oauth/access_token";
      const userUrl = deps.githubOAuth.userUrl ?? "https://api.github.com/user";

      const tokenRes = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          client_id: deps.githubOAuth.clientId,
          client_secret: deps.githubOAuth.clientSecret,
          code,
          redirect_uri: deps.githubOAuth.redirectUri,
        }),
      });
      if (!tokenRes.ok) {
        return reply.code(502).send({
          error: {
            message: "OAuth token exchange failed.",
            type: "server_error",
            code: "oauth_exchange_failed",
          },
        });
      }
      const tokenBody = (await tokenRes.json()) as { access_token?: unknown };
      if (typeof tokenBody.access_token !== "string" || !tokenBody.access_token) {
        return reply.code(502).send({
          error: {
            message: "OAuth provider returned no access token.",
            type: "server_error",
            code: "oauth_missing_token",
          },
        });
      }

      const userRes = await fetchImpl(userUrl, {
        headers: {
          authorization: `Bearer ${tokenBody.access_token}`,
          accept: "application/vnd.github+json",
          "user-agent": "veyra-control-plane",
        },
      });
      if (!userRes.ok) {
        return reply.code(502).send({
          error: {
            message: "Failed to fetch identity profile from GitHub.",
            type: "server_error",
            code: "oauth_profile_failed",
          },
        });
      }
      const ghUser = (await userRes.json()) as {
        id?: unknown;
        login?: unknown;
        name?: unknown;
      };
      if (
        (typeof ghUser.id !== "number" && typeof ghUser.id !== "string") ||
        typeof ghUser.login !== "string"
      ) {
        return reply.code(502).send({
          error: {
            message: "GitHub profile payload was incomplete.",
            type: "server_error",
            code: "oauth_profile_invalid",
          },
        });
      }
      const ghId = String(ghUser.id);
      const displayName =
        typeof ghUser.name === "string" && ghUser.name.trim()
          ? ghUser.name.trim()
          : ghUser.login;

      // Treat unknown identities strictly as unassigned (zero access until explicitly granted).
      const profile =
        (await deps.sessionStore.findUserByGithubIdentity(ghId)) ??
        (await deps.sessionStore.upsertUnassignedGithubUser(
          ghId,
          ghUser.login,
          displayName,
        ));

      const { rawToken } = await deps.sessionStore.createSession(
        profile,
        "github_oauth",
      );
      reply.header("set-cookie", formatSessionCookie(rawToken, { secure: secureCookie }));
      return reply.redirect(stateCheck.redirectTo);
    },
  );

  app.get<{
    Querystring: { from?: string; to?: string; team?: string; buckets?: string };
  }>("/api/overview", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: {
          message: "Authentication required for workspace overview.",
          type: "authentication_error",
          code: "unauthorized",
        },
      });
    }
    if (!session.capabilities.canViewOverview) {
      return reply.code(403).send({
        error: {
          message: "Your account is unassigned and does not have workspace access.",
          type: "permission_error",
          code: "forbidden_unassigned",
        },
      });
    }
    if (!deps.overviewStore) {
      return reply.code(503).send({
        error: {
          message: "Overview store is not configured.",
          type: "server_error",
          code: "overview_unavailable",
        },
      });
    }

    const interval = parseAbsoluteInterval(request.query);
    if (!interval.ok) {
      return reply.code(400).send({
        error: {
          message: interval.message,
          type: "invalid_request_error",
          code: "invalid_interval",
        },
      });
    }

    const authorizedTeams = await resolveAuthorizedTeams(session);
    const requestedSlug = request.query.team?.trim() || null;
    let scopedTeams = authorizedTeams;
    let scopeLabel = session.capabilities.canViewAllTeams
      ? "All teams"
      : authorizedTeams[0]?.name ?? "Workspace";
    if (requestedSlug && requestedSlug !== "all") {
      const match = authorizedTeams.find((t) => t.slug === requestedSlug);
      if (!match) {
        return reply.code(403).send({
          error: {
            message: "You do not have access to the requested team.",
            type: "permission_error",
            code: "forbidden_team_scope",
          },
        });
      }
      scopedTeams = [match];
      scopeLabel = match.name;
    }

    const rawBuckets = Number(request.query.buckets ?? "12");
    const bucketCount = Number.isFinite(rawBuckets)
      ? Math.min(Math.max(Math.round(rawBuckets), 4), 24)
      : 12;

    const overview = await deps.overviewStore.getOverview({
      teams: scopedTeams,
      selectedTeamSlug: requestedSlug && requestedSlug !== "all" ? requestedSlug : null,
      scopeLabel,
      environmentLabel: envLabel,
      isSimulated: Boolean(deps.isSimulated),
      fromIso: interval.fromIso,
      toIso: interval.toIso,
      bucketCount,
      canOpenTracesForTeam: () => session.capabilities.canViewPrivateTraces,
      ...(deps.getDroppedEventCount
        ? { droppedEventCount: deps.getDroppedEventCount() }
        : {}),
    });

    return reply.code(200).send(overview);
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      since?: string;
      until?: string;
      from?: string;
      to?: string;
      team?: string;
      outcome?: string;
      provider?: string;
      providerMode?: string;
      routeKey?: string;
      sort?: string;
    };
  }>("/api/activity", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: {
          message: "Authentication required for control-plane reads.",
          type: "authentication_error",
          code: "unauthorized",
        },
      });
    }
    if (!session.capabilities.canViewPrivateTraces) {
      return reply.code(403).send({
        error: {
          message:
            "Aggregate-only access does not include private team trace reads.",
          type: "permission_error",
          code: "forbidden_private_traces",
        },
      });
    }

    const authorizedTeams = await resolveAuthorizedTeams(session);
    const requestedSlug = request.query.team?.trim() || null;

    const rawLimit = Number(request.query.limit ?? "50");
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.round(rawLimit), 1), 200)
      : 50;

    const options: {
      limit: number;
      cursor?: string;
      sinceIso?: string;
      untilIso?: string;
      outcome?: ActivityOutcomeFilter;
      provider?: ProviderId | "all";
      providerMode?: "final" | "attempted";
      routeKey?: string;
      sort?: "time_desc" | "duration_desc" | "cost_desc";
    } = { limit };

    if (request.query.cursor && /^\d+$/.test(request.query.cursor.trim())) {
      options.cursor = request.query.cursor.trim();
    }
    const fromRaw = request.query.from ?? request.query.since;
    const toRaw = request.query.to ?? request.query.until;
    if (fromRaw && !Number.isNaN(Date.parse(fromRaw))) {
      options.sinceIso = new Date(fromRaw).toISOString();
    }
    if (toRaw && !Number.isNaN(Date.parse(toRaw))) {
      options.untilIso = new Date(toRaw).toISOString();
    }
    if (
      request.query.outcome &&
      VALID_OUTCOMES.has(request.query.outcome as ActivityOutcomeFilter)
    ) {
      options.outcome = request.query.outcome as ActivityOutcomeFilter;
    }
    if (request.query.provider && request.query.provider !== "all") {
      const normalized = normalizeProviderId(request.query.provider);
      if (normalized) {
        options.provider = normalized;
      }
    }
    if (request.query.providerMode === "attempted" || request.query.providerMode === "final") {
      options.providerMode = request.query.providerMode;
    }
    if (request.query.routeKey && request.query.routeKey.trim() && request.query.routeKey !== "all") {
      const rk = request.query.routeKey.trim().toLowerCase();
      if (rk === "unknown" || /^[a-z0-9][a-z0-9_-]{0,47}$/.test(rk)) {
        options.routeKey = rk;
      }
    }
    if (
      request.query.sort === "time_desc" ||
      request.query.sort === "duration_desc" ||
      request.query.sort === "cost_desc"
    ) {
      options.sort = request.query.sort;
    }

    // 04B fix: properly query ALL authorized teams when team=all (never silently pick authorizedTeams[0]!).
    const wantsAllAuthorized =
      requestedSlug === "all" ||
      (requestedSlug === null && session.capabilities.canViewAllTeams);
    if (wantsAllAuthorized) {
      if (deps.store.listActivityAcrossTeams) {
        const windowData = await deps.store.listActivityAcrossTeams(
          authorizedTeams,
          options,
        );
        return reply.code(200).send(windowData);
      }
      return reply.code(501).send({
        error: {
          message: "Cross-team activity query is not implemented by the configured store.",
          type: "server_error",
          code: "cross_team_unavailable",
        },
      });
    }

    const team = requestedSlug
      ? authorizedTeams.find((t) => t.slug === requestedSlug)
      : authorizedTeams[0];

    if (!team) {
      return reply.code(403).send({
        error: {
          message: "You do not have access to the requested team activity.",
          type: "permission_error",
          code: "forbidden_team_scope",
        },
      });
    }

    const windowData = await deps.store.listActivity(
      team.id,
      { name: team.name, environment: team.environment },
      options,
    );

    return reply.code(200).send(windowData);
  });

  // ── Milestone 04B Team Administration, API Keys & Budget Management ──
  const getTeamMembershipRole = (
    session: WorkspaceSession,
    teamSlug: string,
  ): "platform_operator" | "aggregate_viewer" | "team_owner" | "team_engineer" | null => {
    if (session.role === "platform_operator") return "platform_operator";
    const membership = session.teams.find((t) => t.slug === teamSlug);
    if (membership) return membership.role;
    if (session.role === "aggregate_viewer") return "aggregate_viewer";
    return null;
  };

  app.get<{
    Querystring: { search?: string; sort?: string; page?: string; pageSize?: string };
  }>("/api/teams", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!session.capabilities.canViewOverview) {
      return reply.code(403).send({
        error: { message: "Unassigned accounts cannot view teams.", type: "permission_error", code: "forbidden_unassigned" },
      });
    }
    if (!deps.teamAdminStore) {
      return reply.code(503).send({
        error: { message: "Team administration store is not configured.", type: "server_error", code: "team_admin_unavailable" },
      });
    }

    const sortParam =
      request.query.sort === "name" || request.query.sort === "keys"
        ? request.query.sort
        : "spend";
    const pageRaw = Number(request.query.page ?? "1");
    const pageSizeRaw = Number(request.query.pageSize ?? "10");

    const result = await deps.teamAdminStore.listTeams({
      authorizedTeamIds: session.capabilities.canViewAllTeams
        ? "all"
        : session.teams.map((t) => t.id),
      ...(request.query.search ? { search: request.query.search } : {}),
      sort: sortParam,
      page: Number.isFinite(pageRaw) ? Math.max(1, Math.round(pageRaw)) : 1,
      pageSize: Number.isFinite(pageSizeRaw) ? Math.min(Math.max(Math.round(pageSizeRaw), 1), 50) : 10,
      canCreateTeam: session.role === "platform_operator",
      isSimulated: Boolean(deps.isSimulated),
    });
    return reply.code(200).send(result);
  });

  app.post<{
    Body: {
      slug?: string;
      name?: string;
      environment?: string;
      ownerUserId?: string;
      ownerLogin?: string;
      ownerDisplayName?: string;
      defaultProvider?: ProviderId;
      defaultModel?: string;
      budgetMicroInr?: number | null;
      tokenBudget?: number | null;
      ceilingMicroInr?: number | null;
      ceilingTokenBudget?: number | null;
      rpmLimit?: number | null;
    };
  }>("/api/teams", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (session.role !== "platform_operator") {
      return reply.code(403).send({
        error: { message: "Only platform operators may create teams.", type: "permission_error", code: "forbidden_create_team" },
      });
    }
    if (!deps.teamAdminStore) {
      return reply.code(503).send({
        error: { message: "Team administration store is not configured.", type: "server_error", code: "team_admin_unavailable" },
      });
    }
    const b = request.body;
    if (!b.slug || !b.name || (!b.ownerLogin && !b.ownerUserId)) {
      return reply.code(400).send({
        error: {
          message: "slug, name, and an existing ownerLogin or ownerUserId are required.",
          type: "invalid_request_error",
          code: "invalid_team_payload",
        },
      });
    }
    if (!deps.sessionStore?.resolveExistingUser) {
      return reply.code(503).send({
        error: {
          message: "Workspace identity resolution is unavailable.",
          type: "server_error",
          code: "identity_resolver_unavailable",
        },
      });
    }
    const resolvedOwner = await deps.sessionStore.resolveExistingUser({
      ...(b.ownerUserId?.trim() ? { userId: b.ownerUserId.trim() } : {}),
      ...(b.ownerLogin?.trim() ? { login: b.ownerLogin.trim() } : {}),
    });
    if (!resolvedOwner.ok) {
      const status = resolvedOwner.code === "identity_conflict" ? 409 : 400;
      return reply.code(status).send({
        error: {
          message: resolvedOwner.message,
          type: status === 409 ? "conflict_error" : "invalid_request_error",
          code: resolvedOwner.code,
        },
      });
    }
    try {
      const created = await deps.teamAdminStore.createTeam(
        {
          slug: b.slug.trim().toLowerCase(),
          name: b.name.trim(),
          environment: b.environment ?? envLabel.toLowerCase(),
          ownerUserId: resolvedOwner.user.userId,
          ownerLogin: resolvedOwner.user.login,
          ownerDisplayName: resolvedOwner.user.displayName,
          defaultProvider: b.defaultProvider ?? "openai",
          defaultModel: b.defaultModel ?? "gpt-sim",
          allowedModels: [
            { provider: b.defaultProvider ?? "openai", model: b.defaultModel ?? "gpt-sim" },
          ],
          ceilingMicroInr: b.ceilingMicroInr ?? null,
          ceilingTokenBudget: b.ceilingTokenBudget ?? null,
          budgetMicroInr: b.budgetMicroInr ?? null,
          tokenBudget: b.tokenBudget ?? null,
          rpmLimit: b.rpmLimit ?? null,
        },
        { userId: session.userId, login: session.login, isPlatformOperator: true },
      );
      if (deps.sessionStore.addTeamMembership) {
        await deps.sessionStore.addTeamMembership(resolvedOwner.user.userId, {
          id: created.id,
          slug: created.slug,
          name: created.name,
          environment: created.environment,
          role: "team_owner",
        });
      }
      return await reply.code(201).send(created);
    } catch (err) {
      if (err instanceof TeamAdminError) {
        return reply.code(err.status).send({
          error: { message: err.message, type: "invalid_request_error", code: err.code },
        });
      }
      throw err;
    }
  });

  app.get<{ Params: { slug: string } }>("/api/teams/:slug", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!deps.teamAdminStore) {
      return reply.code(503).send({
        error: { message: "Team administration store is not configured.", type: "server_error", code: "team_admin_unavailable" },
      });
    }
    const slug = request.params.slug.trim();
    const role = getTeamMembershipRole(session, slug);
    if (!role) {
      return reply.code(403).send({
        error: { message: "You do not have access to this team.", type: "permission_error", code: "forbidden_team_scope" },
      });
    }
    const isOperator = role === "platform_operator";
    const isOwner = role === "team_owner";
    const isAggregate = role === "aggregate_viewer";
    const detail = await deps.teamAdminStore.getTeamDetail({
      slug,
      includeKeysAndAudit: !isAggregate,
      canEditCeilings: isOperator,
      canEditOperatingLimits: isOperator || isOwner,
      canManageKeys: isOperator || isOwner,
      isSimulated: Boolean(deps.isSimulated),
    });
    if (!detail) {
      return reply.code(404).send({
        error: { message: "Team not found.", type: "not_found_error", code: "team_not_found" },
      });
    }
    return reply.code(200).send(detail);
  });

  app.patch<{
    Params: { slug: string };
    Body: {
      expectedVersion?: number;
      budgetMicroInr?: number | null;
      tokenBudget?: number | null;
      ceilingMicroInr?: number | null;
      ceilingTokenBudget?: number | null;
    };
  }>("/api/teams/:slug/limits", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!deps.teamAdminStore) {
      return reply.code(503).send({
        error: { message: "Team administration store is not configured.", type: "server_error", code: "team_admin_unavailable" },
      });
    }
    const slug = request.params.slug.trim();
    const role = getTeamMembershipRole(session, slug);
    if (role !== "platform_operator" && role !== "team_owner") {
      return reply.code(403).send({
        error: { message: "Only platform operators or team owners may edit team limits.", type: "permission_error", code: "forbidden_edit_limits" },
      });
    }
    const b = request.body;
    if (typeof b.expectedVersion !== "number" || !Number.isInteger(b.expectedVersion)) {
      return reply.code(400).send({
        error: { message: "expectedVersion integer is required for optimistic concurrency.", type: "invalid_request_error", code: "missing_expected_version" },
      });
    }
    try {
      const updated = await deps.teamAdminStore.updateLimits({
        slug,
        expectedVersion: b.expectedVersion,
        actor: {
          userId: session.userId,
          login: session.login,
          isPlatformOperator: role === "platform_operator",
        },
        ...(b.budgetMicroInr !== undefined ? { budgetMicroInr: b.budgetMicroInr } : {}),
        ...(b.tokenBudget !== undefined ? { tokenBudget: b.tokenBudget } : {}),
        ...(b.ceilingMicroInr !== undefined ? { ceilingMicroInr: b.ceilingMicroInr } : {}),
        ...(b.ceilingTokenBudget !== undefined ? { ceilingTokenBudget: b.ceilingTokenBudget } : {}),
      });
      return await reply.code(200).send(updated);
    } catch (err) {
      if (err instanceof TeamAdminError) {
        return reply.code(err.status).send({
          error: { message: err.message, type: err.status === 409 ? "conflict_error" : "permission_error", code: err.code },
        });
      }
      throw err;
    }
  });

  app.post<{
    Params: { slug: string };
    Body: { label?: string; rpmLimit?: number | null };
  }>("/api/teams/:slug/keys", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!deps.teamAdminStore) {
      return reply.code(503).send({
        error: { message: "Team administration store is not configured.", type: "server_error", code: "team_admin_unavailable" },
      });
    }
    const slug = request.params.slug.trim();
    const role = getTeamMembershipRole(session, slug);
    if (role !== "platform_operator" && role !== "team_owner") {
      return reply.code(403).send({
        error: { message: "Only platform operators or team owners may issue API keys.", type: "permission_error", code: "forbidden_manage_keys" },
      });
    }
    const label = request.body.label?.trim() ?? "";
    if (!label || label.length > 80) {
      return reply.code(400).send({
        error: { message: "Key label must be 1–80 characters.", type: "invalid_request_error", code: "invalid_key_label" },
      });
    }
    const rpmLimit = request.body.rpmLimit ?? null;
    if (rpmLimit !== null && (!Number.isInteger(rpmLimit) || rpmLimit < 1 || rpmLimit > 10_000)) {
      return reply.code(400).send({
        error: { message: "rpmLimit must be an integer between 1 and 10000 or null.", type: "invalid_request_error", code: "invalid_rpm_limit" },
      });
    }
    try {
      const issued = await deps.teamAdminStore.issueKey({
        slug,
        label,
        rpmLimit,
        actor: {
          userId: session.userId,
          login: session.login,
          isPlatformOperator: role === "platform_operator",
        },
      });
      // One-time secret response must never be cached.
      reply.header("cache-control", "no-store");
      reply.header("pragma", "no-cache");
      return await reply.code(201).send(issued);
    } catch (err) {
      if (err instanceof TeamAdminError) {
        return reply.code(err.status).send({
          error: { message: err.message, type: "invalid_request_error", code: err.code },
        });
      }
      throw err;
    }
  });

  app.post<{ Params: { slug: string; keyId: string } }>(
    "/api/teams/:slug/keys/:keyId/revoke",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) {
        return reply.code(403).send({
          error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
        });
      }
      const session = await resolveWorkspaceSession(request);
      if (!session) {
        return reply.code(401).send({
          error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
        });
      }
      if (!deps.teamAdminStore) {
        return reply.code(503).send({
          error: { message: "Team administration store is not configured.", type: "server_error", code: "team_admin_unavailable" },
        });
      }
      const slug = request.params.slug.trim();
      const role = getTeamMembershipRole(session, slug);
      if (role !== "platform_operator" && role !== "team_owner") {
        return reply.code(403).send({
          error: { message: "Only platform operators or team owners may revoke API keys.", type: "permission_error", code: "forbidden_manage_keys" },
        });
      }
      try {
        const revoked = await deps.teamAdminStore.revokeKey({
          slug,
          keyId: request.params.keyId,
          actor: {
            userId: session.userId,
            login: session.login,
            isPlatformOperator: role === "platform_operator",
          },
        });
        return await reply.code(200).send(revoked);
      } catch (err) {
        if (err instanceof TeamAdminError) {
          return reply.code(err.status).send({
            error: { message: err.message, type: "not_found_error", code: err.code },
          });
        }
        throw err;
      }
    },
  );

  // ── Milestone 04C: Routing Studio, Chaos Playground & Privacy Lens ──
  const VALID_CHAOS_SCENARIOS = new Set<ChaosScenarioId>([
    "primary_unavailable",
    "upstream_429",
    "timeout_before_first_event",
    "stream_interrupted_after_content",
    "all_unavailable",
  ]);
  const VALID_ROUTING_POLICIES = new Set<RoutingPolicyId>([
    "default",
    "cheapest",
    "fastest",
    "best_quality",
  ]);

  const deriveSandboxSessionId = (request: FastifyRequest, session: WorkspaceSession): string => {
    const tok = extractSessionToken(request) ?? "nosession";
    // Keep stable per authenticated browser session without exposing raw token.
    return `sbx_${session.userId}_${tok.slice(0, 12)}`;
  };

  app.get("/api/routes", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!session.capabilities.canViewPrivateTraces) {
      return reply.code(403).send({
        error: { message: "Aggregate-only and unassigned accounts cannot inspect route configurations.", type: "permission_error", code: "forbidden_routes" },
      });
    }
    if (!deps.routingStudioStore) {
      return reply.code(503).send({
        error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
      });
    }
    const routes = await deps.routingStudioStore.listRoutes({
      authorizedTeamIds: session.capabilities.canViewAllTeams
        ? "all"
        : session.teams.map((t) => t.id),
      canPublishForTeam: (slug) => {
        const r = getTeamMembershipRole(session, slug);
        return r === "platform_operator" || r === "team_owner";
      },
    });
    return reply.code(200).send({
      routes,
      isSimulated: Boolean(deps.isSimulated),
    });
  });

  app.get<{ Params: { team: string; route: string } }>(
    "/api/routes/:team/:route",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) {
        return reply.code(401).send({
          error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
        });
      }
      if (!session.capabilities.canViewPrivateTraces) {
        return reply.code(403).send({
          error: { message: "Route configuration is restricted for this role.", type: "permission_error", code: "forbidden_routes" },
        });
      }
      if (!deps.routingStudioStore) {
        return reply.code(503).send({
          error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
        });
      }
      const teamSlug = request.params.team.trim().toLowerCase();
      const routeKey = request.params.route.trim().toLowerCase();
      const role = getTeamMembershipRole(session, teamSlug);
      if (role !== "platform_operator" && role !== "team_owner" && role !== "team_engineer") {
        return reply.code(403).send({
          error: { message: "You do not have access to this team's route.", type: "permission_error", code: "forbidden_team_scope" },
        });
      }
      const bundle = await deps.routingStudioStore.getRouteBundle({ teamSlug, routeKey });
      if (!bundle) {
        return reply.code(404).send({
          error: { message: "Route not found.", type: "not_found_error", code: "route_not_found" },
        });
      }
      const catalog = deps.getRouteCatalog ? await deps.getRouteCatalog() : [];
      const configuredProviders: ProviderId[] = deps.configuredProviders
        ? [...deps.configuredProviders]
        : Array.from(new Set(catalog.map((c) => c.provider)));
      const canPublish = role === "platform_operator" || role === "team_owner";
      const response: RouteStudioDetailResponse = {
        team: bundle.team,
        routeKey,
        activeRevision: bundle.activeRevision,
        revisions: bundle.revisions,
        catalog,
        configuredProviders,
        permissions: {
          canPreview: true,
          canPublish,
          canRunChaos: Boolean(deps.chaosRunner && !isProduction),
          canEditBlockedTopics: canPublish,
        },
        chaosEnabled: Boolean(deps.chaosRunner && !isProduction),
        isSimulated: Boolean(deps.isSimulated),
      };
      return reply.code(200).send(response);
    },
  );

  app.post<{
    Params: { team: string; route: string };
    Body: {
      policy?: RoutingPolicyId;
      deployments?: RouteDeploymentConfig[];
      profile?: Partial<RoutePreviewProfile>;
    };
  }>("/api/routes/:team/:route/preview", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!session.capabilities.canViewPrivateTraces) {
      return reply.code(403).send({
        error: { message: "Route previews are restricted for this role.", type: "permission_error", code: "forbidden_routes" },
      });
    }
    if (!deps.routingStudioStore) {
      return reply.code(503).send({
        error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
      });
    }
    const teamSlug = request.params.team.trim().toLowerCase();
    const routeKey = request.params.route.trim().toLowerCase();
    const role = getTeamMembershipRole(session, teamSlug);
    if (role !== "platform_operator" && role !== "team_owner" && role !== "team_engineer") {
      return reply.code(403).send({
        error: { message: "You do not have access to this team's route.", type: "permission_error", code: "forbidden_team_scope" },
      });
    }
    const bundle = await deps.routingStudioStore.getRouteBundle({ teamSlug, routeKey });
    if (!bundle) {
      return reply.code(404).send({
        error: { message: "Route not found.", type: "not_found_error", code: "route_not_found" },
      });
    }

    const catalog = deps.getRouteCatalog ? await deps.getRouteCatalog() : [];
    const catalogByKey = new Map(catalog.map((c) => [`${c.provider}:${c.model}`, c]));
    const configuredSet = new Set<ProviderId>(
      deps.configuredProviders ?? catalog.map((c) => c.provider),
    );

    const profile: RoutePreviewProfile = {
      model: request.body.profile?.model?.trim() || "auto",
      requiresStream: Boolean(request.body.profile?.requiresStream),
      requiresTools: Boolean(request.body.profile?.requiresTools),
      estimatedPromptTokens: Math.min(Math.max(Math.round(request.body.profile?.estimatedPromptTokens ?? 250), 1), 32000),
      estimatedCompletionTokens: Math.min(Math.max(Math.round(request.body.profile?.estimatedCompletionTokens ?? 150), 1), 8192),
    };

    const hydrate = (depsList: readonly RouteDeploymentConfig[]): RouteCandidateEvidenceInput[] => {
      const out: RouteCandidateEvidenceInput[] = [];
      depsList.forEach((d, idx) => {
        const meta = catalogByKey.get(`${d.provider}:${d.model}`);
        if (!meta) return;
        out.push({
          ...meta,
          provider: d.provider,
          model: d.model,
          enabled: d.enabled !== false,
          priority: idx,
          capabilities: d.capabilities ?? meta.capabilities ?? { tools: true, stream: true },
        });
      });
      return out;
    };

    const nowMs = Date.now();
    const activePlan = planRouteWithEvidence({
      requestedModel: profile.model,
      policy: bundle.activeRevision.policy,
      candidates: hydrate(bundle.activeRevision.deployments),
      configuredProviders: configuredSet,
      requiresTools: profile.requiresTools,
      requiresStream: profile.requiresStream,
      estimatedPromptTokens: profile.estimatedPromptTokens,
      estimatedCompletionTokens: profile.estimatedCompletionTokens,
      nowMs,
    });

    const draftPolicy: RoutingPolicyId =
      request.body.policy && VALID_ROUTING_POLICIES.has(request.body.policy)
        ? request.body.policy
        : bundle.activeRevision.policy;
    const draftDeployments = Array.isArray(request.body.deployments)
      ? request.body.deployments
      : bundle.activeRevision.deployments;
    const draftPlan = planRouteWithEvidence({
      requestedModel: profile.model,
      policy: draftPolicy,
      candidates: hydrate(draftDeployments),
      configuredProviders: configuredSet,
      requiresTools: profile.requiresTools,
      requiresStream: profile.requiresStream,
      estimatedPromptTokens: profile.estimatedPromptTokens,
      estimatedCompletionTokens: profile.estimatedCompletionTokens,
      nowMs,
    });

    const activeOrder = activePlan.selected.map((c) => `${c.provider}:${c.model}`).join(",");
    const draftOrder = draftPlan.selected.map((c) => `${c.provider}:${c.model}`).join(",");
    const hasDiff =
      draftPolicy !== bundle.activeRevision.policy || activeOrder !== draftOrder;

    const out: RoutePreviewResponse = {
      observedAtIso: new Date(nowMs).toISOString(),
      profile,
      activeVersion: bundle.activeRevision.version,
      activePlan,
      draftPlan,
      hasDiff,
    };
    return reply.code(200).send(out);
  });

  app.post<{
    Params: { team: string; route: string };
    Body: {
      expectedVersion?: number;
      policy?: RoutingPolicyId;
      deployments?: RouteDeploymentConfig[];
      changeSummary?: string;
    };
  }>("/api/routes/:team/:route/publish", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!deps.routingStudioStore) {
      return reply.code(503).send({
        error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
      });
    }
    const teamSlug = request.params.team.trim().toLowerCase();
    const routeKey = request.params.route.trim().toLowerCase();
    const role = getTeamMembershipRole(session, teamSlug);
    if (role !== "platform_operator" && role !== "team_owner") {
      return reply.code(403).send({
        error: { message: "Only team owners or platform operators may publish routes.", type: "permission_error", code: "forbidden_publish_route" },
      });
    }
    const b = request.body;
    if (typeof b.expectedVersion !== "number" || !Number.isInteger(b.expectedVersion)) {
      return reply.code(400).send({
        error: { message: "expectedVersion integer is required.", type: "invalid_request_error", code: "missing_expected_version" },
      });
    }
    if (!b.policy || !VALID_ROUTING_POLICIES.has(b.policy) || !Array.isArray(b.deployments)) {
      return reply.code(400).send({
        error: { message: "Valid policy and deployments array are required.", type: "invalid_request_error", code: "invalid_route_payload" },
      });
    }
    const catalog = deps.getRouteCatalog ? await deps.getRouteCatalog() : [];
    const configuredSet = new Set<ProviderId>(
      deps.configuredProviders ?? catalog.map((c) => c.provider),
    );
    try {
      const published = await deps.routingStudioStore.publishRoute({
        teamSlug,
        routeKey,
        expectedVersion: b.expectedVersion,
        policy: b.policy,
        deployments: b.deployments,
        changeSummary: b.changeSummary ?? null,
        actor: {
          userId: session.userId,
          login: session.login,
          isPlatformOperator: role === "platform_operator",
        },
        configuredProviders: configuredSet,
        approvedCatalog: catalog.map((c) => ({ provider: c.provider, model: c.model })),
      });
      return await reply.code(200).send(published);
    } catch (err) {
      if (err instanceof TeamAdminError) {
        return reply.code(err.status).send({
          error: { message: err.message, type: err.status === 409 ? "conflict_error" : "invalid_request_error", code: err.code },
        });
      }
      throw err;
    }
  });

  app.post<{
    Params: { team: string; route: string };
    Body: { expectedVersion?: number; targetVersion?: number };
  }>("/api/routes/:team/:route/rollback", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!deps.routingStudioStore) {
      return reply.code(503).send({
        error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
      });
    }
    const teamSlug = request.params.team.trim().toLowerCase();
    const routeKey = request.params.route.trim().toLowerCase();
    const role = getTeamMembershipRole(session, teamSlug);
    if (role !== "platform_operator" && role !== "team_owner") {
      return reply.code(403).send({
        error: { message: "Only team owners or platform operators may roll back routes.", type: "permission_error", code: "forbidden_rollback_route" },
      });
    }
    const { expectedVersion, targetVersion } = request.body;
    if (
      typeof expectedVersion !== "number" ||
      !Number.isInteger(expectedVersion) ||
      typeof targetVersion !== "number" ||
      !Number.isInteger(targetVersion)
    ) {
      return reply.code(400).send({
        error: { message: "expectedVersion and targetVersion integers are required.", type: "invalid_request_error", code: "invalid_rollback_payload" },
      });
    }
    try {
      const rolled = await deps.routingStudioStore.rollbackRoute({
        teamSlug,
        routeKey,
        expectedVersion,
        targetVersion,
        actor: {
          userId: session.userId,
          login: session.login,
          isPlatformOperator: role === "platform_operator",
        },
      });
      return await reply.code(200).send(rolled);
    } catch (err) {
      if (err instanceof TeamAdminError) {
        return reply.code(err.status).send({
          error: { message: err.message, type: err.status === 409 ? "conflict_error" : "invalid_request_error", code: err.code },
        });
      }
      throw err;
    }
  });

  app.post<{
    Params: { team: string; route: string };
    Body: {
      scenario?: string;
      policy?: RoutingPolicyId;
      deployments?: RouteDeploymentConfig[];
      profile?: Partial<RoutePreviewProfile>;
    };
  }>("/api/routes/:team/:route/chaos/run", async (request, reply) => {
    if (!deps.chaosRunner || isProduction) {
      return reply.code(404).send({
        error: { message: "Chaos Playground is disabled outside configured simulation.", type: "not_found_error", code: "chaos_disabled" },
      });
    }
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!session.capabilities.canViewPrivateTraces) {
      return reply.code(403).send({
        error: { message: "Chaos Playground is restricted for this role.", type: "permission_error", code: "forbidden_chaos" },
      });
    }
    const teamSlug = request.params.team.trim().toLowerCase();
    const routeKey = request.params.route.trim().toLowerCase();
    const role = getTeamMembershipRole(session, teamSlug);
    if (role !== "platform_operator" && role !== "team_owner" && role !== "team_engineer") {
      return reply.code(403).send({
        error: { message: "You do not have access to this team's route.", type: "permission_error", code: "forbidden_team_scope" },
      });
    }
    const scenario = request.body.scenario as ChaosScenarioId | undefined;
    if (!scenario || !VALID_CHAOS_SCENARIOS.has(scenario)) {
      return reply.code(400).send({
        error: { message: "Unknown or disallowed chaos scenario.", type: "invalid_request_error", code: "invalid_chaos_scenario" },
      });
    }
    const catalog = deps.getRouteCatalog ? await deps.getRouteCatalog() : [];
    const approvedSet = new Set(catalog.map((c) => `${c.provider}:${c.model}`));
    const bundle = deps.routingStudioStore
      ? await deps.routingStudioStore.getRouteBundle({ teamSlug, routeKey })
      : null;
    const rawDeps = Array.isArray(request.body.deployments)
      ? request.body.deployments
      : bundle?.activeRevision.deployments ?? [];
    const sanitizedDeps: RouteDeploymentConfig[] = [];
    for (let i = 0; i < rawDeps.length; i += 1) {
      const d = rawDeps[i];
      if (!d || !approvedSet.has(`${d.provider}:${d.model}`)) {
        return reply.code(400).send({
          error: { message: "Chaos deployments must come strictly from the approved catalog.", type: "invalid_request_error", code: "unapproved_deployment" },
        });
      }
      const caps = d.capabilities
        ? {
            ...(d.capabilities.tools !== undefined ? { tools: d.capabilities.tools } : {}),
            ...(d.capabilities.stream !== undefined ? { stream: d.capabilities.stream } : {}),
          }
        : undefined;
      sanitizedDeps.push({
        provider: d.provider,
        model: d.model,
        enabled: d.enabled !== false,
        priority: i,
        ...(caps ? { capabilities: caps } : {}),
      });
    }
    if (sanitizedDeps.length === 0) {
      return reply.code(400).send({
        error: { message: "At least one approved deployment is required.", type: "invalid_request_error", code: "invalid_deployments" },
      });
    }
    const policy: RoutingPolicyId =
      request.body.policy && VALID_ROUTING_POLICIES.has(request.body.policy)
        ? request.body.policy
        : bundle?.activeRevision.policy ?? "default";
    const profile: RoutePreviewProfile = {
      model: request.body.profile?.model?.trim() || "auto",
      requiresStream: Boolean(request.body.profile?.requiresStream),
      requiresTools: Boolean(request.body.profile?.requiresTools),
      estimatedPromptTokens: 250,
      estimatedCompletionTokens: 150,
    };
    const result = await deps.chaosRunner.runExperiment({
      sessionId: deriveSandboxSessionId(request, session),
      teamSlug,
      routeKey,
      scenario,
      policy,
      deployments: sanitizedDeps,
      profile,
    });
    return reply.code(200).send(result);
  });

  app.post<{ Params: { team: string; route: string } }>(
    "/api/routes/:team/:route/chaos/reset",
    async (request, reply) => {
      if (!deps.chaosRunner || isProduction) {
        return reply.code(404).send({
          error: { message: "Chaos Playground is disabled outside configured simulation.", type: "not_found_error", code: "chaos_disabled" },
        });
      }
      if (!verifySameOriginMutation(request)) {
        return reply.code(403).send({
          error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
        });
      }
      const session = await resolveWorkspaceSession(request);
      if (!session) {
        return reply.code(401).send({
          error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
        });
      }
      const res = await deps.chaosRunner.resetSession(deriveSandboxSessionId(request, session));
      return reply.code(200).send({ ok: true, ...res });
    },
  );

  app.get<{
    Params: { team: string; route: string };
    Querystring: { from?: string; to?: string };
  }>("/api/routes/:team/:route/privacy", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!session.capabilities.canViewPrivateTraces) {
      return reply.code(403).send({
        error: { message: "Privacy details are withheld for aggregate-only or unassigned accounts.", type: "permission_error", code: "forbidden_privacy" },
      });
    }
    if (!deps.routingStudioStore) {
      return reply.code(503).send({
        error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
      });
    }
    const teamSlug = request.params.team.trim().toLowerCase();
    const routeKey = request.params.route.trim().toLowerCase();
    const role = getTeamMembershipRole(session, teamSlug);
    if (role !== "platform_operator" && role !== "team_owner" && role !== "team_engineer") {
      return reply.code(403).send({
        error: { message: "You do not have access to this team's privacy report.", type: "permission_error", code: "forbidden_team_scope" },
      });
    }
    const interval = parseAbsoluteInterval(request.query);
    if (!interval.ok) {
      return reply.code(400).send({
        error: { message: interval.message, type: "invalid_request_error", code: "invalid_interval" },
      });
    }
    const bundle = await deps.routingStudioStore.getRouteBundle({ teamSlug, routeKey });
    if (!bundle) {
      return reply.code(404).send({
        error: { message: "Route not found.", type: "not_found_error", code: "route_not_found" },
      });
    }
    const privacy = await deps.routingStudioStore.getPrivacyLens({
      teamId: bundle.team.id,
      teamSlug: bundle.team.slug,
      teamName: bundle.team.name,
      routeKey,
      fromIso: interval.fromIso,
      toIso: interval.toIso,
      droppedEventCount: deps.getDroppedEventCount ? deps.getDroppedEventCount() : 0,
      canEditBlockedTopics: role === "platform_operator" || role === "team_owner",
      isSimulated: Boolean(deps.isSimulated),
    });
    return reply.code(200).send(privacy);
  });

  app.get("/api/privacy/redaction-demo/samples", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!session.capabilities.canViewPrivateTraces) {
      return reply.code(403).send({
        error: { message: "Redaction demo is restricted for this role.", type: "permission_error", code: "forbidden_privacy" },
      });
    }
    return reply.code(200).send({
      samples: deps.redactionDemoSamples ?? [],
    });
  });

  app.post<{ Body: { sampleId?: string } }>(
    "/api/privacy/redaction-demo",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) {
        return reply.code(401).send({
          error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
        });
      }
      if (!session.capabilities.canViewPrivateTraces) {
        return reply.code(403).send({
          error: { message: "Redaction demo is restricted for this role.", type: "permission_error", code: "forbidden_privacy" },
        });
      }
      if (!deps.runRedactionDemo) {
        return reply.code(404).send({
          error: { message: "Redaction demo is not configured.", type: "not_found_error", code: "demo_unavailable" },
        });
      }
      const sampleId = request.body.sampleId?.trim() ?? "";
      const result = deps.runRedactionDemo(sampleId);
      if (!result) {
        return reply.code(400).send({
          error: { message: "Only built-in synthetic sample IDs are permitted.", type: "invalid_request_error", code: "invalid_sample_id" },
        });
      }
      return reply.code(200).send(result);
    },
  );

  app.patch<{
    Params: { slug: string };
    Body: { expectedVersion?: number; blockedTopics?: string[] };
  }>("/api/teams/:slug/blocked-topics", async (request, reply) => {
    if (!verifySameOriginMutation(request)) {
      return reply.code(403).send({
        error: { message: "Cross-origin mutation rejected.", type: "permission_error", code: "csrf_rejected" },
      });
    }
    const session = await resolveWorkspaceSession(request);
    if (!session) {
      return reply.code(401).send({
        error: { message: "Authentication required.", type: "authentication_error", code: "unauthorized" },
      });
    }
    if (!deps.routingStudioStore) {
      return reply.code(503).send({
        error: { message: "Routing studio store is not configured.", type: "server_error", code: "routing_unavailable" },
      });
    }
    const slug = request.params.slug.trim().toLowerCase();
    const role = getTeamMembershipRole(session, slug);
    if (role !== "platform_operator" && role !== "team_owner") {
      return reply.code(403).send({
        error: { message: "Only team owners or platform operators may edit blocked topics.", type: "permission_error", code: "forbidden_blocked_topics" },
      });
    }
    const { expectedVersion, blockedTopics } = request.body;
    if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || !Array.isArray(blockedTopics)) {
      return reply.code(400).send({
        error: { message: "expectedVersion and blockedTopics string array are required.", type: "invalid_request_error", code: "invalid_blocked_topics_payload" },
      });
    }
    try {
      const updated = await deps.routingStudioStore.updateBlockedTopics({
        teamSlug: slug,
        expectedVersion,
        blockedTopics: blockedTopics.filter((t): t is string => typeof t === "string"),
        actor: {
          userId: session.userId,
          login: session.login,
          isPlatformOperator: role === "platform_operator",
        },
      });
      return await reply.code(200).send(updated);
    } catch (err) {
      if (err instanceof TeamAdminError) {
        return reply.code(err.status).send({
          error: { message: err.message, type: err.status === 409 ? "conflict_error" : "invalid_request_error", code: err.code },
        });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string }; Querystring: { sandbox?: string } }>(
    "/api/requests/:id",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) {
        return reply.code(401).send({
          error: {
            message: "Authentication required for control-plane reads.",
            type: "authentication_error",
            code: "unauthorized",
          },
        });
      }
      if (!session.capabilities.canViewPrivateTraces) {
        return reply.code(403).send({
          error: {
            message:
              "Aggregate-only access does not include private team trace reads.",
            type: "permission_error",
            code: "forbidden_private_traces",
          },
        });
      }

      const traceId = request.params.id.trim();
      if (!traceId) {
        return reply.code(400).send({
          error: {
            message: "Trace ID is required.",
            type: "invalid_request_error",
            code: "invalid_trace_id",
          },
        });
      }

      // Check caller's isolated Chaos Playground session ONLY when explicitly requested.
      if (request.query.sandbox === "1" && deps.chaosRunner && !isProduction) {
        const sandboxTrace = await deps.chaosRunner.getSessionTrace(
          deriveSandboxSessionId(request, session),
          traceId,
        );
        if (sandboxTrace) {
          return reply.code(200).send({
            trace: sandboxTrace,
            windowMeta: {
              teamLabel: sandboxTrace.team,
              routeLabel: "Chaos Sandbox (isolated)",
              intervalLabel: "Simulation run",
              environmentLabel: "Sandbox",
              isSampleData: true,
            },
          });
        }
        return reply.code(404).send({
          error: {
            message: "Sandbox trace not found in this session.",
            type: "not_found_error",
            code: "trace_not_found",
          },
        });
      }

      const authorizedTeams = await resolveAuthorizedTeams(session);
      for (const team of authorizedTeams) {
        const trace = await deps.store.getTrace(team.id, team.name, traceId);
        if (trace) {
          return reply.code(200).send({
            trace,
            windowMeta: {
              teamLabel: team.name,
              routeLabel: "Gateway",
              intervalLabel: "Latest recorded",
              environmentLabel: trace.environment,
              isSampleData: Boolean(deps.isSimulated),
            },
          });
        }
      }

      // Return 404 both for nonexistent traces AND traces owned by another team.
      return reply.code(404).send({
        error: {
          message: "Trace not found for this team.",
          type: "not_found_error",
          code: "trace_not_found",
        },
      });
    },
  );

  // --- Milestone 06: Prompt Registry, Evaluation Datasets, Runs, Release Gate, Promote & Rollback ---

  const resolvePromptTeam = async (session: WorkspaceSession, slug: string) => {
    const authorized = await resolveAuthorizedTeams(session);
    const match = authorized.find((t) => t.slug === slug);
    if (!match) return null;
    const isOperator = session.role === "platform_operator";
    const membership = session.teams.find((m) => m.slug === slug);
    const canManage = isOperator || membership?.role === "team_owner";
    const canRead =
      isOperator || membership?.role === "team_owner" || membership?.role === "team_engineer";
    return { team: match, canManage, canRead };
  };

  const handlePromptErr = (err: unknown, reply: { code: (s: number) => { send: (b: unknown) => unknown } }) => {
    if (err instanceof PromptEvalError) {
      return reply.code(err.statusCode).send({
        error: { message: err.message, code: err.code },
        ...(err.gate ? { gate: err.gate } : {}),
      });
    }
    return reply.code(500).send({
      error: { message: "Prompt registry operation failed.", code: "prompt_store_error" },
    });
  };

  app.get("/api/prompts", async (request, reply) => {
    const session = await resolveWorkspaceSession(request);
    if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
    if (!deps.promptEvalStore) {
      return reply.code(503).send({ error: { message: "Prompt registry is not configured.", code: "prompt_registry_unavailable" } });
    }
    const authorized = await resolveAuthorizedTeams(session);
    const isOperator = session.role === "platform_operator";
    const prompts = [];
    for (const t of authorized) {
      const m = session.teams.find((x) => x.slug === t.slug);
      if (!isOperator && m?.role !== "team_owner" && m?.role !== "team_engineer") continue;
      const list = await deps.promptEvalStore.listPrompts(t.id);
      prompts.push(...list);
    }
    return reply.code(200).send({
      prompts,
      evalModels: deps.evalModels ?? [],
      isSimulated: Boolean(deps.isSimulated),
    });
  });

  app.get<{ Params: { slug: string; name: string } }>(
    "/api/teams/:slug/prompts/:name",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved || !resolved.canRead) return reply.code(404).send({ error: { message: "Prompt not found.", code: "not_found" } });
      const detail = await deps.promptEvalStore.getPromptDetail(resolved.team.id, request.params.name);
      if (!detail) return reply.code(404).send({ error: { message: "Prompt not found.", code: "not_found" } });
      return reply.code(200).send({
        ...detail,
        canManage: resolved.canManage,
        evalModels: deps.evalModels ?? [],
        isSimulated: Boolean(deps.isSimulated),
      });
    },
  );

  app.put<{
    Params: { slug: string; name: string };
    Body: { body?: string; variables?: PromptVariableDef[]; changeNote?: string; expectedRevision?: number };
  }>(
    "/api/teams/:slug/prompts/:name/draft",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved) return reply.code(404).send({ error: { message: "Prompt not found.", code: "not_found" } });
      try {
        const prompt = await deps.promptEvalStore.saveDraft({
          teamId: resolved.team.id,
          promptName: request.params.name,
          body: request.body.body ?? "",
          variables: Array.isArray(request.body.variables) ? request.body.variables : [],
          changeNote: request.body.changeNote ?? "",
          expectedRevision: request.body.expectedRevision ?? 0,
          actor: { userId: session.userId, login: session.login, canManage: resolved.canManage },
        });
        return await reply.code(200).send({ prompt });
      } catch (err) {
        return handlePromptErr(err, reply);
      }
    },
  );

  app.post<{
    Params: { slug: string; name: string };
    Body: { label?: string; body?: string; variables?: PromptVariableDef[]; changeNote?: string; expectedRevision?: number };
  }>(
    "/api/teams/:slug/prompts/:name/publish",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved) return reply.code(404).send({ error: { message: "Prompt not found.", code: "not_found" } });
      try {
        const out = await deps.promptEvalStore.publishVersion({
          teamId: resolved.team.id,
          promptName: request.params.name,
          ...(request.body.label ? { label: request.body.label } : {}),
          ...(request.body.body !== undefined ? { body: request.body.body } : {}),
          ...(request.body.variables ? { variables: request.body.variables } : {}),
          changeNote: request.body.changeNote ?? "",
          expectedRevision: request.body.expectedRevision ?? 0,
          actor: { userId: session.userId, login: session.login, canManage: resolved.canManage },
        });
        return await reply.code(201).send(out);
      } catch (err) {
        return handlePromptErr(err, reply);
      }
    },
  );

  app.get<{ Params: { slug: string; datasetSlug: string } }>(
    "/api/teams/:slug/eval-datasets/:datasetSlug",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved || !resolved.canRead) return reply.code(404).send({ error: { message: "Dataset not found.", code: "not_found" } });
      const detail = await deps.promptEvalStore.getDatasetDetail(resolved.team.id, request.params.datasetSlug);
      if (!detail) return reply.code(404).send({ error: { message: "Dataset not found.", code: "not_found" } });
      return reply.code(200).send({ ...detail, canManage: resolved.canManage });
    },
  );

  app.post<{
    Params: { slug: string; datasetSlug: string };
    Body: {
      title?: string;
      customerMessage?: string;
      orderId?: string | null;
      expectedOutcome?: EvalDatasetCase["expectedOutcome"];
      expectedRawDecision?: EvalDatasetCase["expectedRawDecision"];
      critical?: boolean;
      requiredTools?: string[];
      prohibitedTools?: string[];
      frozenOrderState?: EvalDatasetCase["frozenOrder"];
    };
  }>(
    "/api/teams/:slug/eval-datasets/:datasetSlug/cases",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved) return reply.code(404).send({ error: { message: "Dataset not found.", code: "not_found" } });
      const b = request.body;
      const evalCase: EvalDatasetCase = {
        caseKey: `saved_${Date.now().toString(36)}`,
        title: (b.title ?? "Saved regression case").slice(0, 140),
        category: "saved_regression",
        customerMessage: (b.customerMessage ?? "Synthetic refund check").slice(0, 600),
        orderId: b.orderId ?? null,
        frozenOrder: b.frozenOrderState ?? null,
        expectedOutcome: b.expectedOutcome ?? "clarification_needed",
        expectedRawDecision: b.expectedRawDecision ?? "clarify_no_write",
        requiredTools: Array.isArray(b.requiredTools) ? b.requiredTools : [],
        prohibitedTools: Array.isArray(b.prohibitedTools) ? b.prohibitedTools : [],
        critical: Boolean(b.critical),
      };
      try {
        const out = await deps.promptEvalStore.addDatasetCase({
          teamId: resolved.team.id,
          datasetSlug: request.params.datasetSlug,
          evalCase,
          actor: { userId: session.userId, login: session.login, canManage: resolved.canManage },
        });
        return await reply.code(201).send(out);
      } catch (err) {
        return handlePromptErr(err, reply);
      }
    },
  );

  app.post<{
    Params: { slug: string; name: string };
    Body: {
      datasetSlug?: string;
      baselineVersion?: number;
      candidateVersion?: number;
      models?: EvalModelTarget[];
    };
  }>(
    "/api/teams/:slug/prompts/:name/eval-runs",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved) return reply.code(404).send({ error: { message: "Team not found.", code: "not_found" } });
      // Never return 202 with no execution path!
      if (!deps.onEnqueueEvalRun) {
        return reply.code(503).send({
          error: {
            message: "Evaluation runner dispatch is not configured on this control plane.",
            code: "eval_dispatch_unavailable",
          },
        });
      }
      const models =
        Array.isArray(request.body.models) && request.body.models.length > 0
          ? request.body.models
          : deps.evalModels ?? [];
      try {
        const run = await deps.promptEvalStore.createEvalRun({
          teamId: resolved.team.id,
          teamSlug: resolved.team.slug,
          promptName: request.params.name,
          datasetSlug: request.body.datasetSlug ?? "refund-regression",
          baselineVersion: request.body.baselineVersion ?? 1,
          candidateVersion: request.body.candidateVersion ?? 2,
          models,
          isSimulated: Boolean(deps.isSimulated),
          environment:
            resolved.team.environment === "production" ||
            resolved.team.environment === "staging" ||
            resolved.team.environment === "sandbox"
              ? resolved.team.environment
              : "local",
          actor: { userId: session.userId, login: session.login, canManage: resolved.canManage },
        });
        try {
          await deps.onEnqueueEvalRun({ runId: run.id, teamId: run.teamId });
        } catch {
          await deps.promptEvalStore.setEvalRunStatus(
            run.id,
            "failed",
            "Failed to enqueue evaluation job; run marked failed for retry.",
          );
          return await reply.code(503).send({
            error: {
              message: "Failed to enqueue evaluation run; marked failed for retry.",
              code: "eval_enqueue_failed",
              runId: run.id,
            },
          });
        }
        return await reply.code(202).send({ run });
      } catch (err) {
        return handlePromptErr(err, reply);
      }
    },
  );

  app.get<{ Params: { runId: string } }>(
    "/api/eval-runs/:runId",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const authorized = await resolveAuthorizedTeams(session);
      const isOperator = session.role === "platform_operator";
      for (const t of authorized) {
        const detail = await deps.promptEvalStore.getEvalRunDetail(t.id, request.params.runId);
        if (detail) {
          const m = session.teams.find((x) => x.slug === t.slug);
          const canManage = isOperator || m?.role === "team_owner";
          const promptDetail = await deps.promptEvalStore.getPromptDetail(t.id, detail.run.promptName);
          const gate = await deps.promptEvalStore.checkPromotionGate({
            teamId: t.id,
            promptName: detail.run.promptName,
            targetVersion: detail.run.candidateVersion,
            evalRunId: detail.run.id,
            ...(deps.evalModels && deps.evalModels.length > 0
              ? { approvedModels: deps.evalModels }
              : {}),
            actorCanManage: canManage,
          });
          return reply.code(200).send({
            ...detail,
            prompt: promptDetail?.prompt ?? null,
            gate,
            canManage,
          });
        }
      }
      return reply.code(404).send({ error: { message: "Evaluation run not found.", code: "not_found" } });
    },
  );

  app.post<{ Params: { runId: string } }>(
    "/api/eval-runs/:runId/cancel",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const run = await deps.promptEvalStore.getEvalRunById(request.params.runId);
      if (!run) return reply.code(404).send({ error: { message: "Evaluation run not found.", code: "not_found" } });
      const resolved = await resolvePromptTeam(session, run.teamSlug);
      if (!resolved?.canManage) return reply.code(403).send({ error: { message: "Permission denied.", code: "forbidden" } });
      if (deps.onCancelEvalRun) await deps.onCancelEvalRun(run.id);
      const updated = await deps.promptEvalStore.setEvalRunStatus(run.id, "cancelled", "Cancelled by operator.");
      return reply.code(200).send({ run: updated });
    },
  );

  app.post<{
    Params: { slug: string; name: string };
    Body: {
      targetVersion?: number;
      evalRunId?: string;
      targetEnvironment?: "local" | "sandbox" | "staging" | "production";
      expectedRevision?: number;
      note?: string;
    };
  }>(
    "/api/teams/:slug/prompts/:name/promote",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved) return reply.code(404).send({ error: { message: "Prompt not found.", code: "not_found" } });
      try {
        const out = await deps.promptEvalStore.promoteVersion({
          teamId: resolved.team.id,
          promptName: request.params.name,
          targetVersion: request.body.targetVersion ?? 0,
          evalRunId: request.body.evalRunId ?? "",
          ...(request.body.targetEnvironment !== undefined
            ? { targetEnvironment: request.body.targetEnvironment }
            : {}),
          ...(deps.evalModels && deps.evalModels.length > 0
            ? { approvedModels: deps.evalModels }
            : {}),
          expectedRevision: request.body.expectedRevision ?? 0,
          note: request.body.note ?? "",
          actor: { userId: session.userId, login: session.login, canManage: resolved.canManage },
        });
        return await reply.code(200).send(out);
      } catch (err) {
        return handlePromptErr(err, reply);
      }
    },
  );

  app.post<{
    Params: { slug: string; name: string };
    Body: { targetVersion?: number; expectedRevision?: number; note?: string };
  }>(
    "/api/teams/:slug/prompts/:name/rollback",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.promptEvalStore) return reply.code(503).send({ error: { message: "Prompt registry unavailable.", code: "prompt_registry_unavailable" } });
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved) return reply.code(404).send({ error: { message: "Prompt not found.", code: "not_found" } });
      try {
        const prompt = await deps.promptEvalStore.rollbackVersion({
          teamId: resolved.team.id,
          promptName: request.params.name,
          ...(request.body.targetVersion !== undefined ? { targetVersion: request.body.targetVersion } : {}),
          expectedRevision: request.body.expectedRevision ?? 0,
          note: request.body.note ?? "",
          actor: { userId: session.userId, login: session.login, canManage: resolved.canManage },
        });
        return await reply.code(200).send({ prompt });
      } catch (err) {
        return handlePromptErr(err, reply);
      }
    },
  );

  app.get<{ Params: { slug: string; route: string } }>(
    "/api/teams/:slug/routes/:route/cache",
    async (request, reply) => {
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.semanticCacheStore) {
        return reply.code(503).send({ error: { message: "Semantic cache store is not configured.", code: "cache_store_unavailable" } });
      }
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved || !resolved.canRead) {
        return reply.code(404).send({ error: { message: "Route not found.", code: "not_found" } });
      }
      const env =
        resolved.team.environment === "production" ||
        resolved.team.environment === "staging" ||
        resolved.team.environment === "sandbox"
          ? resolved.team.environment
          : "local";
      const cfg = await deps.semanticCacheStore.getConfig(
        resolved.team.id,
        env,
        request.params.route.toLowerCase(),
      );
      return await reply.code(200).send({
        config: cfg ?? {
          teamId: resolved.team.id,
          environment: env,
          routeKey: request.params.route.toLowerCase(),
          enabled: false,
          approvedFaqOnly: true,
          similarityThreshold: 0.88,
          ttlSeconds: 3600,
          knowledgeRevision: "kb-v1",
          embeddingModelRevision: "Xenova/paraphrase-multilingual-MiniLM-L12-v2@rev1",
          revision: 0,
          updatedByLogin: "system",
          updatedAtIso: new Date().toISOString(),
        },
        canManage: resolved.canManage,
      });
    },
  );

  app.put<{
    Params: { slug: string; route: string };
    Body: {
      enabled?: boolean;
      similarityThreshold?: number;
      ttlSeconds?: number;
      knowledgeRevision?: string;
      expectedRevision?: number;
    };
  }>(
    "/api/teams/:slug/routes/:route/cache",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) {
        return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      }
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.semanticCacheStore) {
        return reply.code(503).send({ error: { message: "Semantic cache store is not configured.", code: "cache_store_unavailable" } });
      }
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved?.canManage) {
        return reply.code(403).send({ error: { message: "Owner or operator role required.", code: "forbidden" } });
      }
      const env =
        resolved.team.environment === "production" ||
        resolved.team.environment === "staging" ||
        resolved.team.environment === "sandbox"
          ? resolved.team.environment
          : "local";
      try {
        const cfg = await deps.semanticCacheStore.upsertConfig({
          teamId: resolved.team.id,
          environment: env,
          routeKey: request.params.route.toLowerCase(),
          enabled: Boolean(request.body.enabled),
          similarityThreshold: request.body.similarityThreshold ?? 0.88,
          ttlSeconds: request.body.ttlSeconds ?? 3600,
          ...(request.body.knowledgeRevision ? { knowledgeRevision: request.body.knowledgeRevision } : {}),
          ...(request.body.expectedRevision !== undefined && request.body.expectedRevision > 0
            ? { expectedRevision: request.body.expectedRevision }
            : {}),
          actorLogin: session.login,
        });
        return await reply.code(200).send({ config: cfg });
      } catch (err) {
        return reply.code(409).send({
          error: {
            message: err instanceof Error ? err.message : "Failed to update cache config.",
            code: "cache_config_conflict",
          },
        });
      }
    },
  );

  app.post<{ Params: { slug: string; route: string } }>(
    "/api/teams/:slug/routes/:route/cache/invalidate",
    async (request, reply) => {
      if (!verifySameOriginMutation(request)) {
        return reply.code(403).send({ error: { message: "CSRF rejected.", code: "csrf_rejected" } });
      }
      const session = await resolveWorkspaceSession(request);
      if (!session) return reply.code(401).send({ error: { message: "Not authenticated.", code: "unauthorized" } });
      if (!deps.semanticCacheStore) {
        return reply.code(503).send({ error: { message: "Semantic cache store is not configured.", code: "cache_store_unavailable" } });
      }
      const resolved = await resolvePromptTeam(session, request.params.slug);
      if (!resolved?.canManage) {
        return reply.code(403).send({ error: { message: "Owner or operator role required.", code: "forbidden" } });
      }
      const env =
        resolved.team.environment === "production" ||
        resolved.team.environment === "staging" ||
        resolved.team.environment === "sandbox"
          ? resolved.team.environment
          : "local";
      const out = await deps.semanticCacheStore.invalidate({
        teamId: resolved.team.id,
        environment: env,
        routeKey: request.params.route.toLowerCase(),
        nowMs: Date.now(),
      });
      return await reply.code(200).send(out);
    },
  );

  return app;
}
