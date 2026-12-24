import {
  parseActivityWindow,
  parseIssuedApiKeyResponse,
  parseOverviewResponse,
  parseTeamDetailResponse,
  parseTeamDirectoryResponse,
  parseTraceRecord,
  parseWorkspaceSession,
  type ActivityDataResult,
  type ActivityOutcomeFilter,
  type ActivityWindow,
  type ApiKeySummary,
  type ChaosExperimentResponse,
  type ChaosScenarioId,
  type DataSourceMode,
  type IssuedApiKeyResponse,
  type OverviewResponse,
  type PrivacyLensResponse,
  type ProviderId,
  type RedactionDemoResponse,
  type RedactionDemoSample,
  type RouteDeploymentConfig,
  type RoutePreviewProfile,
  type RoutePreviewResponse,
  type RouteRevisionRecord,
  type RouteStudioDetailResponse,
  type RouteSummaryItem,
  type RoutingPolicyId,
  type TeamDetailResponse,
  type TeamDirectoryResponse,
  type TraceLookupResult,
  type WorkspaceSession,
} from "@veyra/contracts";

export interface FetchOptions {
  /** Demo-only simulation flag; strictly ignored in live and unconfigured modes. */
  demoState?: "default" | "empty" | "loading" | "error";
  signal?: AbortSignal;
  team?: string | null;
  from?: string | null;
  to?: string | null;
  cursor?: string | null;
  limit?: number;
  outcome?: ActivityOutcomeFilter;
  provider?: ProviderId | "all";
  providerMode?: "final" | "attempted";
  routeKey?: string | null;
  sort?: "time_desc" | "duration_desc" | "cost_desc";
}

export interface SimulationPersonaOption {
  id: string;
  label: string;
  description: string;
  role: string;
}

export class ApiAccessError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiAccessError";
    this.status = status;
    this.code = code;
  }
}

export interface ActivityRepository {
  readonly mode: DataSourceMode;
  getActivity(options?: FetchOptions): Promise<ActivityDataResult>;
  getTrace(traceId: string, options?: FetchOptions): Promise<TraceLookupResult>;
  getSession?(signal?: AbortSignal): Promise<WorkspaceSession | null>;
  listPersonas?(signal?: AbortSignal): Promise<SimulationPersonaOption[]>;
  selectPersona?(personaId: string): Promise<WorkspaceSession>;
  logout?(): Promise<void>;
  getOverview?(params: {
    from: string;
    to: string;
    team?: string | null;
    buckets?: number;
    signal?: AbortSignal;
  }): Promise<OverviewResponse>;
  getTeams?(params: {
    search?: string;
    sort?: "spend" | "name" | "keys";
    page?: number;
    pageSize?: number;
    signal?: AbortSignal;
  }): Promise<TeamDirectoryResponse>;
  createTeam?(input: {
    slug: string;
    name: string;
    ownerLogin: string;
    ownerDisplayName?: string;
    defaultProvider?: ProviderId;
    defaultModel?: string;
    budgetMicroInr?: number | null;
    ceilingMicroInr?: number | null;
    tokenBudget?: number | null;
    ceilingTokenBudget?: number | null;
  }): Promise<{ id: string; slug: string; name: string; environment: string }>;
  getTeamDetail?(slug: string, signal?: AbortSignal): Promise<TeamDetailResponse>;
  updateTeamLimits?(
    slug: string,
    input: {
      expectedVersion: number;
      budgetMicroInr?: number | null;
      tokenBudget?: number | null;
      ceilingMicroInr?: number | null;
      ceilingTokenBudget?: number | null;
    },
  ): Promise<TeamDetailResponse>;
  issueApiKey?(
    slug: string,
    input: { label: string; rpmLimit: number | null },
  ): Promise<IssuedApiKeyResponse>;
  revokeApiKey?(slug: string, keyId: string): Promise<ApiKeySummary>;
  getRoutes?(signal?: AbortSignal): Promise<{ routes: RouteSummaryItem[]; isSimulated: boolean }>;
  getRouteDetail?(
    teamSlug: string,
    routeKey: string,
    signal?: AbortSignal,
  ): Promise<RouteStudioDetailResponse>;
  previewRoute?(
    teamSlug: string,
    routeKey: string,
    input: {
      policy: RoutingPolicyId;
      deployments: readonly RouteDeploymentConfig[];
      profile: RoutePreviewProfile;
    },
    signal?: AbortSignal,
  ): Promise<RoutePreviewResponse>;
  publishRoute?(
    teamSlug: string,
    routeKey: string,
    input: {
      expectedVersion: number;
      policy: RoutingPolicyId;
      deployments: readonly RouteDeploymentConfig[];
      changeSummary?: string;
    },
  ): Promise<RouteRevisionRecord>;
  rollbackRoute?(
    teamSlug: string,
    routeKey: string,
    input: { expectedVersion: number; targetVersion: number },
  ): Promise<RouteRevisionRecord>;
  runChaosExperiment?(
    teamSlug: string,
    routeKey: string,
    input: {
      scenario: ChaosScenarioId;
      policy: RoutingPolicyId;
      deployments: readonly RouteDeploymentConfig[];
      profile: RoutePreviewProfile;
    },
  ): Promise<ChaosExperimentResponse>;
  resetChaosSession?(teamSlug: string, routeKey: string): Promise<{ clearedTraces: number }>;
  getPrivacyLens?(
    teamSlug: string,
    routeKey: string,
    params: { from: string; to: string; signal?: AbortSignal },
  ): Promise<PrivacyLensResponse>;
  getRedactionDemoSamples?(signal?: AbortSignal): Promise<RedactionDemoSample[]>;
  runRedactionDemo?(sampleId: string): Promise<RedactionDemoResponse>;
  updateBlockedTopics?(
    teamSlug: string,
    input: { expectedVersion: number; blockedTopics: string[] },
  ): Promise<{ teamSlug: string; blockedTopics: string[]; blockedTopicsVersion: number }>;
}

export function isDemoModeEnabled(): boolean {
  return __VEYRA_DEMO_MODE__ && __VEYRA_DATA_MODE__ === "sample";
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

async function parseErrorResponse(response: Response): Promise<ApiAccessError> {
  let code = `http_${response.status}`;
  let message = `Control plane returned HTTP ${response.status}.`;
  try {
    const raw: unknown = await response.json();
    if (typeof raw === "object" && raw !== null && "error" in raw) {
      const inner = (raw as { error?: unknown }).error;
      if (typeof inner === "object" && inner !== null) {
        if ("code" in inner && typeof (inner as { code?: unknown }).code === "string") {
          code = (inner as { code: string }).code;
        }
        if ("message" in inner && typeof (inner as { message?: unknown }).message === "string") {
          message = (inner as { message: string }).message;
        }
      }
    }
  } catch {
    // Keep status-based message when body is not JSON.
  }
  return new ApiAccessError(response.status, code, message);
}

export function createLiveActivityRepository(): ActivityRepository {
  return {
    mode: "live",
    async getSession(signal) {
      const response = await fetch("/api/auth/me", {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401) return null;
      if (!response.ok) throw await parseErrorResponse(response);
      const payload: unknown = await response.json();
      const parsed = parseWorkspaceSession(payload);
      if (!parsed) {
        throw new Error("Control plane returned an invalid session payload.");
      }
      return parsed;
    },
    async listPersonas(signal) {
      const response = await fetch("/api/auth/simulation/personas", {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(signal ? { signal } : {}),
      });
      if (response.status === 404) return [];
      if (!response.ok) throw await parseErrorResponse(response);
      const raw = (await response.json()) as { personas?: unknown };
      if (!Array.isArray(raw.personas)) return [];
      return raw.personas.filter(
        (p): p is SimulationPersonaOption =>
          typeof p === "object" &&
          p !== null &&
          typeof (p as { id?: unknown }).id === "string" &&
          typeof (p as { label?: unknown }).label === "string" &&
          typeof (p as { description?: unknown }).description === "string" &&
          typeof (p as { role?: unknown }).role === "string",
      );
    },
    async selectPersona(personaId) {
      const response = await fetch("/api/auth/session/select", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify({ personaId }),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseWorkspaceSession(await response.json());
      if (!parsed) throw new Error("Invalid session returned from persona switch.");
      return parsed;
    },
    async logout() {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
      });
    },
    async getOverview(params) {
      const sp = new URLSearchParams();
      sp.set("from", params.from);
      sp.set("to", params.to);
      if (params.team && params.team !== "all") sp.set("team", params.team);
      if (params.buckets) sp.set("buckets", String(params.buckets));
      const response = await fetch(`/api/overview?${sp.toString()}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseOverviewResponse(await response.json());
      if (!parsed) {
        throw new Error("Control plane returned an invalid overview payload shape.");
      }
      return parsed;
    },
    async getActivity(options) {
      const sp = new URLSearchParams({ limit: String(options?.limit ?? 50) });
      if (options?.team) sp.set("team", options.team);
      if (options?.from) sp.set("from", options.from);
      if (options?.to) sp.set("to", options.to);
      if (options?.cursor) sp.set("cursor", options.cursor);
      if (options?.outcome && options.outcome !== "all") {
        sp.set("outcome", options.outcome);
      }
      if (options?.provider && options.provider !== "all") {
        sp.set("provider", options.provider);
      }
      if (options?.providerMode) {
        sp.set("providerMode", options.providerMode);
      }
      if (options?.routeKey && options.routeKey !== "all") {
        sp.set("routeKey", options.routeKey);
      }
      if (options?.sort) {
        sp.set("sort", options.sort);
      }
      const response = await fetch(`/api/activity?${sp.toString()}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);

      const payload: unknown = await response.json();
      const windowData = parseActivityWindow(payload);
      if (!windowData) {
        throw new Error(
          "Control plane returned an invalid activity payload shape.",
        );
      }
      return {
        mode: "live",
        window: windowData,
      };
    },
    async getTeams(params) {
      const sp = new URLSearchParams();
      if (params.search) sp.set("search", params.search);
      if (params.sort) sp.set("sort", params.sort);
      if (params.page) sp.set("page", String(params.page));
      if (params.pageSize) sp.set("pageSize", String(params.pageSize));
      const response = await fetch(`/api/teams?${sp.toString()}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseTeamDirectoryResponse(await response.json());
      if (!parsed) throw new Error("Invalid team directory payload.");
      return parsed;
    },
    async createTeam(input) {
      const response = await fetch("/api/teams", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as { id: string; slug: string; name: string; environment: string };
    },
    async getTeamDetail(slug, signal) {
      const response = await fetch(`/api/teams/${encodeURIComponent(slug)}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseTeamDetailResponse(await response.json());
      if (!parsed) throw new Error("Invalid team detail payload.");
      return parsed;
    },
    async updateTeamLimits(slug, input) {
      const response = await fetch(`/api/teams/${encodeURIComponent(slug)}/limits`, {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseTeamDetailResponse(await response.json());
      if (!parsed) throw new Error("Invalid team detail payload.");
      return parsed;
    },
    async issueApiKey(slug, input) {
      const response = await fetch(`/api/teams/${encodeURIComponent(slug)}/keys`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseIssuedApiKeyResponse(await response.json());
      if (!parsed) throw new Error("Invalid key issuance response.");
      return parsed;
    },
    async revokeApiKey(slug, keyId) {
      const response = await fetch(
        `/api/teams/${encodeURIComponent(slug)}/keys/${encodeURIComponent(keyId)}/revoke`,
        {
          method: "POST",
          headers: { accept: "application/json" },
          credentials: "include",
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as ApiKeySummary;
    },
    async getRoutes(signal) {
      const response = await fetch("/api/routes", {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as { routes: RouteSummaryItem[]; isSimulated: boolean };
    },
    async getRouteDetail(teamSlug, routeKey, signal) {
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}`,
        {
          method: "GET",
          headers: { accept: "application/json" },
          credentials: "include",
          ...(signal ? { signal } : {}),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as RouteStudioDetailResponse;
    },
    async previewRoute(teamSlug, routeKey, input, signal) {
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}/preview`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "include",
          body: JSON.stringify(input),
          ...(signal ? { signal } : {}),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as RoutePreviewResponse;
    },
    async publishRoute(teamSlug, routeKey, input) {
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}/publish`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "include",
          body: JSON.stringify(input),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as RouteRevisionRecord;
    },
    async rollbackRoute(teamSlug, routeKey, input) {
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}/rollback`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "include",
          body: JSON.stringify(input),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as RouteRevisionRecord;
    },
    async runChaosExperiment(teamSlug, routeKey, input) {
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}/chaos/run`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "include",
          body: JSON.stringify(input),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as ChaosExperimentResponse;
    },
    async resetChaosSession(teamSlug, routeKey) {
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}/chaos/reset`,
        {
          method: "POST",
          headers: { accept: "application/json" },
          credentials: "include",
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as { clearedTraces: number };
    },
    async getPrivacyLens(teamSlug, routeKey, params) {
      const sp = new URLSearchParams({ from: params.from, to: params.to });
      const response = await fetch(
        `/api/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}/privacy?${sp.toString()}`,
        {
          method: "GET",
          headers: { accept: "application/json" },
          credentials: "include",
          ...(params.signal ? { signal: params.signal } : {}),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as PrivacyLensResponse;
    },
    async getRedactionDemoSamples(signal) {
      const response = await fetch("/api/privacy/redaction-demo/samples", {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const body = (await response.json()) as { samples?: RedactionDemoSample[] };
      return body.samples ?? [];
    },
    async runRedactionDemo(sampleId) {
      const response = await fetch("/api/privacy/redaction-demo", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify({ sampleId }),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as RedactionDemoResponse;
    },
    async updateBlockedTopics(teamSlug, input) {
      const response = await fetch(
        `/api/teams/${encodeURIComponent(teamSlug)}/blocked-topics`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "include",
          body: JSON.stringify(input),
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as {
        teamSlug: string;
        blockedTopics: string[];
        blockedTopicsVersion: number;
      };
    },
    async getTrace(traceId, options) {
      const isSandbox =
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("sandbox") === "1";
      const response = await fetch(
        `/api/requests/${encodeURIComponent(traceId)}${isSandbox ? "?sandbox=1" : ""}`,
        {
          method: "GET",
          headers: { accept: "application/json" },
          credentials: "include",
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
      if (response.status === 404) {
        return {
          mode: "live",
          trace: null,
          windowMeta: null,
        };
      }
      if (!response.ok) throw await parseErrorResponse(response);

      const payload: unknown = await response.json();
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("trace" in payload)
      ) {
        throw new Error(
          "Control plane returned an invalid trace payload shape.",
        );
      }

      const rawTrace = payload.trace;
      const trace = parseTraceRecord(rawTrace);
      if (!trace) {
        throw new Error(
          "Control plane returned a trace that failed contract validation.",
        );
      }

      const rawMeta = (payload as { windowMeta?: unknown }).windowMeta;
      const windowMeta =
        typeof rawMeta === "object" && rawMeta !== null
          ? ({
              teamLabel:
                "teamLabel" in rawMeta && typeof rawMeta.teamLabel === "string"
                  ? rawMeta.teamLabel
                  : trace.team,
              routeLabel:
                "routeLabel" in rawMeta && typeof rawMeta.routeLabel === "string"
                  ? rawMeta.routeLabel
                  : trace.route,
              intervalLabel:
                "intervalLabel" in rawMeta &&
                typeof rawMeta.intervalLabel === "string"
                  ? rawMeta.intervalLabel
                  : "Latest recorded",
              environmentLabel:
                "environmentLabel" in rawMeta &&
                typeof rawMeta.environmentLabel === "string"
                  ? rawMeta.environmentLabel
                  : trace.environment,
              isSampleData: false,
            } satisfies NonNullable<TraceLookupResult["windowMeta"]>)
          : null;

      return {
        mode: "live",
        trace,
        windowMeta,
      };
    },
  };
}

export function createActivityRepository(): ActivityRepository {
  if (__VEYRA_DATA_MODE__ === "live") {
    return createLiveActivityRepository();
  }

  if (!isDemoModeEnabled()) {
    return {
      mode: "unconfigured",
      getActivity() {
        return Promise.resolve({
          mode: "unconfigured",
          window: null,
        });
      },
      getTrace() {
        return Promise.resolve({
          mode: "unconfigured",
          trace: null,
          windowMeta: null,
        });
      },
    };
  }

  return {
    mode: "sample",
    async getActivity(options) {
      if (options?.demoState === "loading") {
        await wait(60_000, options.signal);
      }
      if (options?.demoState === "error") {
        await wait(80, options.signal);
        throw new Error(
          "Could not load activity from the local sample adapter. Retry to reload the recorded interval.",
        );
      }

      const mod = (await import("./fixtures/sampleActivity.js")) as {
        SAMPLE_ACTIVITY_WINDOW: ActivityWindow | null;
      };
      const sampleWindow = mod.SAMPLE_ACTIVITY_WINDOW;

      if (!sampleWindow) {
        return { mode: "unconfigured", window: null };
      }

      if (options?.demoState === "empty") {
        return {
          mode: "sample",
          window: {
            ...sampleWindow,
            requests: [],
          },
        };
      }

      return {
        mode: "sample",
        window: sampleWindow,
      };
    },
    async getTeams(params) {
      const sp = new URLSearchParams();
      if (params.search) sp.set("search", params.search);
      if (params.sort) sp.set("sort", params.sort);
      if (params.page) sp.set("page", String(params.page));
      if (params.pageSize) sp.set("pageSize", String(params.pageSize));
      const response = await fetch(`/api/teams?${sp.toString()}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseTeamDirectoryResponse(await response.json());
      if (!parsed) throw new Error("Invalid team directory payload.");
      return parsed;
    },
    async createTeam(input) {
      const response = await fetch("/api/teams", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as { id: string; slug: string; name: string; environment: string };
    },
    async getTeamDetail(slug, signal) {
      const response = await fetch(`/api/teams/${encodeURIComponent(slug)}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "include",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseTeamDetailResponse(await response.json());
      if (!parsed) throw new Error("Invalid team detail payload.");
      return parsed;
    },
    async updateTeamLimits(slug, input) {
      const response = await fetch(`/api/teams/${encodeURIComponent(slug)}/limits`, {
        method: "PATCH",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseTeamDetailResponse(await response.json());
      if (!parsed) throw new Error("Invalid team detail payload.");
      return parsed;
    },
    async issueApiKey(slug, input) {
      const response = await fetch(`/api/teams/${encodeURIComponent(slug)}/keys`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "include",
        body: JSON.stringify(input),
      });
      if (!response.ok) throw await parseErrorResponse(response);
      const parsed = parseIssuedApiKeyResponse(await response.json());
      if (!parsed) throw new Error("Invalid key issuance response.");
      return parsed;
    },
    async revokeApiKey(slug, keyId) {
      const response = await fetch(
        `/api/teams/${encodeURIComponent(slug)}/keys/${encodeURIComponent(keyId)}/revoke`,
        {
          method: "POST",
          headers: { accept: "application/json" },
          credentials: "include",
        },
      );
      if (!response.ok) throw await parseErrorResponse(response);
      return (await response.json()) as ApiKeySummary;
    },
    async getTrace(traceId, options) {
      if (options?.demoState === "loading") {
        await wait(60_000, options.signal);
      }
      if (options?.demoState === "error") {
        await wait(80, options.signal);
        throw new Error(
          "Trace read failed. The last known view is retained if available.",
        );
      }

      const mod = (await import("./fixtures/sampleActivity.js")) as {
        SAMPLE_ACTIVITY_WINDOW: ActivityWindow | null;
      };
      const sampleWindow = mod.SAMPLE_ACTIVITY_WINDOW;

      if (!sampleWindow) {
        return { mode: "unconfigured", trace: null, windowMeta: null };
      }

      const match =
        sampleWindow.requests.find((r) => r.id === traceId) ?? null;

      return {
        mode: "sample",
        trace: match,
        windowMeta: {
          teamLabel: sampleWindow.teamLabel,
          routeLabel: sampleWindow.routeLabel,
          intervalLabel: sampleWindow.intervalLabel,
          environmentLabel: sampleWindow.environmentLabel,
          isSampleData: sampleWindow.isSampleData,
        },
      };
    },
  };
}
