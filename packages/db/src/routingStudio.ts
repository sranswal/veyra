import { randomUUID } from "node:crypto";
import type {
  AdminAuditEvent,
  PrivacyCategoryCount,
  PrivacyLensResponse,
  ProviderId,
  RedactionCategory,
  RouteDeploymentConfig,
  RouteRevisionRecord,
  RouteSummaryItem,
  RoutingPolicyId,
  TraceEventV2,
} from "@veyra/contracts";
import type { Pool } from "pg";
import { TeamAdminError, type AdminActor } from "./teamAdmin.js";

export interface TeamRouteSnapshot {
  teamId: string;
  teamSlug: string;
  routeKey: string;
  version: number;
  policy: RoutingPolicyId;
  defaultProvider: ProviderId;
  defaultModel: string;
  deployments: readonly RouteDeploymentConfig[];
  blockedTopics: readonly string[];
  blockedTopicsVersion: number;
}

export interface PublishRouteInput {
  teamSlug: string;
  routeKey: string;
  expectedVersion: number;
  policy: RoutingPolicyId;
  deployments: readonly RouteDeploymentConfig[];
  changeSummary?: string | null;
  actor: AdminActor;
  configuredProviders: ReadonlySet<ProviderId>;
  approvedCatalog: readonly { provider: ProviderId; model: string }[];
}

export interface RollbackRouteInput {
  teamSlug: string;
  routeKey: string;
  expectedVersion: number;
  targetVersion: number;
  actor: AdminActor;
}

export interface UpdateBlockedTopicsInput {
  teamSlug: string;
  expectedVersion: number;
  blockedTopics: readonly string[];
  actor: AdminActor;
}

export interface RoutingStudioStore {
  listRoutes(params: {
    authorizedTeamIds: readonly string[] | "all";
    canPublishForTeam: (teamSlug: string) => boolean;
  }): Promise<RouteSummaryItem[]>;
  getRouteBundle(params: {
    teamSlug: string;
    routeKey: string;
  }): Promise<{
    team: {
      id: string;
      slug: string;
      name: string;
      environment: string;
      blockedTopics: readonly string[];
      blockedTopicsVersion: number;
    };
    activeRevision: RouteRevisionRecord;
    revisions: RouteRevisionRecord[];
  } | null>;
  getActiveRouteSnapshot(
    teamId: string,
    routeKey: string,
  ): Promise<TeamRouteSnapshot | null>;
  publishRoute(input: PublishRouteInput): Promise<RouteRevisionRecord>;
  rollbackRoute(input: RollbackRouteInput): Promise<RouteRevisionRecord>;
  updateBlockedTopics(input: UpdateBlockedTopicsInput): Promise<{
    teamSlug: string;
    blockedTopics: string[];
    blockedTopicsVersion: number;
    audit: AdminAuditEvent;
  }>;
  getPrivacyLens(params: {
    teamId: string;
    teamSlug: string;
    teamName: string;
    routeKey: string;
    fromIso: string;
    toIso: string;
    droppedEventCount: number;
    canEditBlockedTopics: boolean;
    isSimulated: boolean;
  }): Promise<PrivacyLensResponse>;
}

const VALID_POLICIES = new Set<RoutingPolicyId>([
  "default",
  "cheapest",
  "fastest",
  "best_quality",
]);

function normalizeAndValidateDeployments(params: {
  deployments: readonly RouteDeploymentConfig[];
  approvedCatalog: readonly { provider: ProviderId; model: string }[];
  configuredProviders: ReadonlySet<ProviderId>;
}): RouteDeploymentConfig[] {
  if (params.deployments.length === 0) {
    throw new TeamAdminError(
      400,
      "invalid_deployments",
      "At least one approved deployment must be configured for a route.",
    );
  }
  const approvedSet = new Set(
    params.approvedCatalog.map((c) => `${c.provider}:${c.model}`),
  );
  const seen = new Set<string>();
  const normalized: RouteDeploymentConfig[] = [];
  for (let idx = 0; idx < params.deployments.length; idx += 1) {
    const raw = params.deployments[idx];
    if (!raw) continue;
    const provider: ProviderId = raw.provider;
    const model: string = raw.model;
    const key = `${provider}:${model}`;
    if (!approvedSet.has(key)) {
      throw new TeamAdminError(
        400,
        "unapproved_deployment",
        `Deployment "${key}" is not in the approved provider catalog.`,
      );
    }
    if (seen.has(key)) {
      throw new TeamAdminError(
        400,
        "duplicate_deployment",
        `Deployment "${key}" appears more than once in the route.`,
      );
    }
    seen.add(key);
    normalized.push({
      provider,
      model,
      enabled: raw.enabled !== false,
      priority: idx,
      ...(raw.credentialPool ? { credentialPool: raw.credentialPool } : {}),
      ...(raw.capabilities ? { capabilities: { ...raw.capabilities } } : {}),
    });
  }
  const usable = normalized.filter(
    (d) => d.enabled !== false && params.configuredProviders.has(d.provider),
  );
  if (usable.length === 0) {
    throw new TeamAdminError(
      400,
      "no_usable_deployment",
      "Cannot publish a route without at least one enabled, configured deployment.",
    );
  }
  return normalized;
}

function formatIstRange(fromIso: string, toIso: string): string {
  const fmt = (iso: string) =>
    new Date(iso).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  return `${fmt(fromIso)} – ${fmt(toIso)} IST`;
}

export const PRIVACY_DISCLAIMERS = {
  maskedFields:
    "Counts represent masked field occurrences across requests, NOT unique customers or people protected.",
  literalTopicLimitation:
    "Blocked-topic enforcement uses Unicode-normalized literal word/phrase matching. It does not detect paraphrases, transliteration, or non-NFKC homoglyphs.",
  blockedTopicsScope:
    "Blocked topics apply team-wide across every route for this team (not only this route).",
} as const;

const CATEGORY_LABELS: Record<RedactionCategory, string> = {
  phone: "Phone numbers",
  email: "Email addresses",
  aadhaar: "Aadhaar numbers",
  pan: "PAN numbers",
};

export function aggregatePrivacyLensFromEvents(params: {
  teamSlug: string;
  teamName: string;
  routeKey: string;
  fromIso: string;
  toIso: string;
  events: readonly TraceEventV2[];
  droppedEventCount: number;
  blockedTopics: readonly string[];
  blockedTopicsVersion: number;
  canEditBlockedTopics: boolean;
  isSimulated: boolean;
}): PrivacyLensResponse {
  const fromMs = Date.parse(params.fromIso);
  const toMs = Date.parse(params.toIso);
  const matching = params.events.filter((ev) => {
    const ts = Date.parse(ev.startedAtIso);
    if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) return false;
    // Match named routeKey; legacy records without routeKey count toward "default" ONLY with unknown flag.
    const evRoute = ev.routeKey ?? "default";
    return evRoute === params.routeKey;
  });

  const totals: Record<RedactionCategory, number> = {
    phone: 0,
    email: 0,
    aadhaar: 0,
    pan: 0,
  };
  let legacyUnknownMetadataCount = 0;
  let blockedRequests = 0;
  let schemaRequestedCount = 0;
  let schemaValidFirstPass = 0;
  let schemaRepairedCount = 0;
  let schemaFailedCount = 0;
  let schemaInterruptedOrRefusedCount = 0;

  for (const ev of matching) {
    for (const cat of ["phone", "email", "aadhaar", "pan"] as const) {
      const c = ev.redactionCounts[cat] ?? 0;
      if (typeof c === "number" && c > 0) totals[cat] += c;
    }
    if (
      ev.policyDecision === "blocked_topic" ||
      ev.errorCode === "blocked_topic_policy"
    ) {
      blockedRequests += 1;
    }
    // Missing legacy metadata is explicitly tracked as UNKNOWN, never silently counted as zero.
    if (ev.schemaValidationStatus === undefined || ev.policyDecision === undefined) {
      legacyUnknownMetadataCount += 1;
      continue;
    }
    if (ev.schemaValidationStatus !== "not_requested") {
      schemaRequestedCount += 1;
      if (ev.schemaValidationStatus === "valid") schemaValidFirstPass += 1;
      else if (ev.schemaValidationStatus === "invalid_repaired") schemaRepairedCount += 1;
      else if (ev.schemaValidationStatus === "invalid_failed") schemaFailedCount += 1;
      else if (
        ev.schemaValidationStatus === "interrupted" ||
        ev.schemaValidationStatus === "refused"
      ) {
        schemaInterruptedOrRefusedCount += 1;
      }
    }
  }

  const maskedFieldCounts: PrivacyCategoryCount[] = (
    ["phone", "email", "aadhaar", "pan"] as const
  ).map((category) => ({
    category,
    label: CATEGORY_LABELS[category],
    maskedFieldCount: totals[category],
  }));

  const hasCoverageGap =
    params.droppedEventCount > 0 || legacyUnknownMetadataCount > 0;
  const noteParts: string[] = [];
  if (params.droppedEventCount > 0) {
    noteParts.push(
      `${params.droppedEventCount} trace ${params.droppedEventCount === 1 ? "event" : "events"} dropped before ingestion.`,
    );
  }
  if (legacyUnknownMetadataCount > 0) {
    noteParts.push(
      `${legacyUnknownMetadataCount} legacy ${legacyUnknownMetadataCount === 1 ? "request lacks" : "requests lack"} guardrail metadata (reported as unknown, not zero).`,
    );
  }

  return {
    teamSlug: params.teamSlug,
    teamName: params.teamName,
    routeKey: params.routeKey,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    intervalLabelIst: formatIstRange(params.fromIso, params.toIso),
    totalRequests: matching.length,
    legacyUnknownMetadataCount,
    hasCoverageGap,
    coverageNote: noteParts.length > 0 ? noteParts.join(" ") : null,
    droppedEventCount: params.droppedEventCount,
    maskedFieldCounts,
    totalMaskedFields:
      totals.phone + totals.email + totals.aadhaar + totals.pan,
    maskedFieldsDisclaimer: PRIVACY_DISCLAIMERS.maskedFields,
    blockedRequests,
    schemaRequestedCount,
    schemaValidFirstPass,
    schemaRepairedCount,
    schemaFailedCount,
    schemaInterruptedOrRefusedCount,
    literalTopicLimitation: PRIVACY_DISCLAIMERS.literalTopicLimitation,
    blockedTopicsScopeNote: PRIVACY_DISCLAIMERS.blockedTopicsScope,
    blockedTopics: [...params.blockedTopics],
    blockedTopicsVersion: params.blockedTopicsVersion,
    canEditBlockedTopics: params.canEditBlockedTopics,
    isSimulated: params.isSimulated,
  };
}

export interface MemoryRouteSeed {
  teamId: string;
  teamSlug: string;
  teamName: string;
  environment: string;
  routeKey: string;
  policy: RoutingPolicyId;
  deployments: readonly RouteDeploymentConfig[];
  blockedTopics?: readonly string[];
}

export function createMemoryRoutingStudioStore(options: {
  initialRoutes: readonly MemoryRouteSeed[];
  getTraceEvents?: () => readonly TraceEventV2[];
  onBlockedTopicsUpdated?: (teamId: string, topics: string[]) => void;
  now?: () => number;
}): RoutingStudioStore & {
  listAuditEvents(teamId: string): AdminAuditEvent[];
} {
  const now = options.now ?? (() => Date.now());
  const teamMeta = new Map<
    string,
    {
      id: string;
      slug: string;
      name: string;
      environment: string;
      blockedTopics: string[];
      blockedTopicsVersion: number;
    }
  >();
  // key: `${teamId}:${routeKey}` -> immutable ordered revisions
  const revisionsByKey = new Map<string, RouteRevisionRecord[]>();
  const auditEvents: AdminAuditEvent[] = [];

  for (const seed of options.initialRoutes) {
    if (!teamMeta.has(seed.teamId)) {
      teamMeta.set(seed.teamId, {
        id: seed.teamId,
        slug: seed.teamSlug,
        name: seed.teamName,
        environment: seed.environment,
        blockedTopics: [...(seed.blockedTopics ?? [])],
        blockedTopicsVersion: 1,
      });
    }
    const firstEnabled =
      seed.deployments.find((d) => d.enabled !== false) ?? seed.deployments[0];
    if (!firstEnabled) continue;
    const rev: RouteRevisionRecord = {
      id: `rev_${randomUUID()}`,
      teamId: seed.teamId,
      teamSlug: seed.teamSlug,
      routeKey: seed.routeKey,
      version: 1,
      policy: seed.policy,
      defaultProvider: firstEnabled.provider,
      defaultModel: firstEnabled.model,
      deployments: seed.deployments.map((d, idx) => ({
        ...d,
        enabled: d.enabled !== false,
        priority: idx,
        ...(d.capabilities ? { capabilities: { ...d.capabilities } } : {}),
      })),
      isActive: true,
      publishedByLogin: "system-seed",
      rolledBackFromVersion: null,
      changeSummary: "Initial seeded revision",
      createdAtIso: new Date(now()).toISOString(),
    };
    revisionsByKey.set(`${seed.teamId}:${seed.routeKey}`, [rev]);
  }

  const findTeamBySlug = (slug: string) => {
    for (const t of teamMeta.values()) {
      if (t.slug === slug) return t;
    }
    return undefined;
  };

  return {
    listAuditEvents(teamId) {
      return auditEvents
        .filter((a) => a.teamId === teamId)
        .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
    },
    listRoutes(params) {
      const allowed =
        params.authorizedTeamIds === "all"
          ? null
          : new Set(params.authorizedTeamIds);
      const out: RouteSummaryItem[] = [];
      for (const revs of revisionsByKey.values()) {
        const active = revs.find((r) => r.isActive);
        if (!active) continue;
        if (allowed && !allowed.has(active.teamId)) continue;
        const meta = teamMeta.get(active.teamId);
        if (!meta) continue;
        out.push({
          teamId: active.teamId,
          teamSlug: active.teamSlug,
          teamName: meta.name,
          environment: meta.environment,
          routeKey: active.routeKey,
          activeVersion: active.version,
          policy: active.policy,
          defaultProvider: active.defaultProvider,
          defaultModel: active.defaultModel,
          deploymentCount: active.deployments.filter((d) => d.enabled !== false).length,
          canPublish: params.canPublishForTeam(active.teamSlug),
        });
      }
      out.sort(
        (a, b) =>
          a.teamName.localeCompare(b.teamName) ||
          a.routeKey.localeCompare(b.routeKey),
      );
      return Promise.resolve(out);
    },
    getRouteBundle(params) {
      const team = findTeamBySlug(params.teamSlug);
      if (!team) return Promise.resolve(null);
      const revs = revisionsByKey.get(`${team.id}:${params.routeKey}`);
      if (!revs || revs.length === 0) return Promise.resolve(null);
      const active = revs.find((r) => r.isActive) ?? revs[revs.length - 1];
      if (!active) return Promise.resolve(null);
      return Promise.resolve({
        team: {
          ...team,
          blockedTopics: [...team.blockedTopics],
        },
        activeRevision: { ...active },
        revisions: [...revs].sort((a, b) => b.version - a.version),
      });
    },
    getActiveRouteSnapshot(teamId, routeKey) {
      const team = teamMeta.get(teamId);
      const revs = revisionsByKey.get(`${teamId}:${routeKey}`);
      const active = revs?.find((r) => r.isActive);
      if (!team || !active) return Promise.resolve(null);
      return Promise.resolve({
        teamId: team.id,
        teamSlug: team.slug,
        routeKey: active.routeKey,
        version: active.version,
        policy: active.policy,
        defaultProvider: active.defaultProvider,
        defaultModel: active.defaultModel,
        deployments: active.deployments.map((d) => ({ ...d })),
        blockedTopics: [...team.blockedTopics],
        blockedTopicsVersion: team.blockedTopicsVersion,
      });
    },
    publishRoute(input) {
      if (!VALID_POLICIES.has(input.policy)) {
        return Promise.reject(
          new TeamAdminError(400, "invalid_policy", "Unknown routing policy."),
        );
      }
      const team = findTeamBySlug(input.teamSlug);
      if (!team) {
        return Promise.reject(
          new TeamAdminError(404, "route_not_found", "Route not found."),
        );
      }
      const mapKey = `${team.id}:${input.routeKey}`;
      const revs = revisionsByKey.get(mapKey);
      const active = revs?.find((r) => r.isActive);
      if (!revs || !active) {
        return Promise.reject(
          new TeamAdminError(404, "route_not_found", "Route not found."),
        );
      }
      if (active.version !== input.expectedVersion) {
        return Promise.reject(
          new TeamAdminError(
            409,
            "stale_version",
            `Route changed concurrently (expected v${input.expectedVersion}, active v${active.version}). Your draft is preserved — refresh to compare.`,
          ),
        );
      }
      let deployments: RouteDeploymentConfig[];
      try {
        deployments = normalizeAndValidateDeployments({
          deployments: input.deployments,
          approvedCatalog: input.approvedCatalog,
          configuredProviders: input.configuredProviders,
        });
      } catch (err) {
        return Promise.reject(
          err instanceof Error ? err : new Error("Invalid route deployments."),
        );
      }
      const primary =
        deployments.find(
          (d) => d.enabled !== false && input.configuredProviders.has(d.provider),
        ) ?? deployments[0];
      if (!primary) {
        return Promise.reject(
          new TeamAdminError(400, "no_usable_deployment", "No usable deployment available."),
        );
      }
      const nextVersion = Math.max(...revs.map((r) => r.version)) + 1;
      // Mark prior active inactive without mutating its historical snapshot fields!
      revs.forEach((r) => {
        if (r.isActive) r.isActive = false;
      });
      const nextRev: RouteRevisionRecord = {
        id: `rev_${randomUUID()}`,
        teamId: team.id,
        teamSlug: team.slug,
        routeKey: input.routeKey,
        version: nextVersion,
        policy: input.policy,
        defaultProvider: primary.provider,
        defaultModel: primary.model,
        deployments,
        isActive: true,
        publishedByLogin: input.actor.login,
        rolledBackFromVersion: null,
        changeSummary:
          input.changeSummary?.trim() ||
          `Published policy=${input.policy} (${deployments.filter((d) => d.enabled !== false).length} active deployments)`,
        createdAtIso: new Date(now()).toISOString(),
      };
      revs.push(nextRev);
      auditEvents.push({
        id: `aud_${randomUUID()}`,
        teamId: team.id,
        actorUserId: input.actor.userId,
        actorLogin: input.actor.login,
        action: "route_published",
        summary: `Published route "${input.routeKey}" v${nextVersion} (policy: ${input.policy}).`,
        beforeSummary: `v${active.version}: policy=${active.policy}, primary=${active.defaultProvider}:${active.defaultModel}`,
        afterSummary: `v${nextVersion}: policy=${nextRev.policy}, primary=${nextRev.defaultProvider}:${nextRev.defaultModel}`,
        createdAtIso: nextRev.createdAtIso,
      });
      return Promise.resolve({ ...nextRev });
    },
    rollbackRoute(input) {
      const team = findTeamBySlug(input.teamSlug);
      if (!team) {
        return Promise.reject(
          new TeamAdminError(404, "route_not_found", "Route not found."),
        );
      }
      const revs = revisionsByKey.get(`${team.id}:${input.routeKey}`);
      const active = revs?.find((r) => r.isActive);
      if (!revs || !active) {
        return Promise.reject(
          new TeamAdminError(404, "route_not_found", "Route not found."),
        );
      }
      if (active.version !== input.expectedVersion) {
        return Promise.reject(
          new TeamAdminError(
            409,
            "stale_version",
            `Route changed concurrently (expected v${input.expectedVersion}, active v${active.version}). Refresh before rolling back.`,
          ),
        );
      }
      const target = revs.find((r) => r.version === input.targetVersion);
      if (!target) {
        return Promise.reject(
          new TeamAdminError(
            404,
            "revision_not_found",
            `Revision v${input.targetVersion} does not exist on this route.`,
          ),
        );
      }
      const nextVersion = Math.max(...revs.map((r) => r.version)) + 1;
      revs.forEach((r) => {
        if (r.isActive) r.isActive = false;
      });
      const rolledRev: RouteRevisionRecord = {
        id: `rev_${randomUUID()}`,
        teamId: team.id,
        teamSlug: team.slug,
        routeKey: input.routeKey,
        version: nextVersion,
        policy: target.policy,
        defaultProvider: target.defaultProvider,
        defaultModel: target.defaultModel,
        deployments: target.deployments.map((d) => ({ ...d })),
        isActive: true,
        publishedByLogin: input.actor.login,
        rolledBackFromVersion: target.version,
        changeSummary: `Rolled back to snapshot from v${target.version}`,
        createdAtIso: new Date(now()).toISOString(),
      };
      revs.push(rolledRev);
      auditEvents.push({
        id: `aud_${randomUUID()}`,
        teamId: team.id,
        actorUserId: input.actor.userId,
        actorLogin: input.actor.login,
        action: "route_rolled_back",
        summary: `Rolled back route "${input.routeKey}" to v${target.version} (created immutable v${nextVersion}).`,
        beforeSummary: `v${active.version}: policy=${active.policy}`,
        afterSummary: `v${nextVersion}: policy=${rolledRev.policy} (from v${target.version})`,
        createdAtIso: rolledRev.createdAtIso,
      });
      return Promise.resolve({ ...rolledRev });
    },
    updateBlockedTopics(input) {
      const team = findTeamBySlug(input.teamSlug);
      if (!team) {
        return Promise.reject(
          new TeamAdminError(404, "team_not_found", "Team not found."),
        );
      }
      if (team.blockedTopicsVersion !== input.expectedVersion) {
        return Promise.reject(
          new TeamAdminError(
            409,
            "stale_version",
            `Blocked topics changed concurrently (expected v${input.expectedVersion}, current v${team.blockedTopicsVersion}). Refresh before saving.`,
          ),
        );
      }
      const cleaned = Array.from(
        new Set(
          input.blockedTopics
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && t.length <= 200),
        ),
      ).slice(0, 100);
      const beforeCount = team.blockedTopics.length;
      team.blockedTopics = cleaned;
      team.blockedTopicsVersion += 1;
      options.onBlockedTopicsUpdated?.(team.id, [...cleaned]);
      const aud: AdminAuditEvent = {
        id: `aud_${randomUUID()}`,
        teamId: team.id,
        actorUserId: input.actor.userId,
        actorLogin: input.actor.login,
        action: "blocked_topics_updated",
        summary: `Updated team-wide blocked topics for ${team.name} (v${team.blockedTopicsVersion}, ${cleaned.length} literal phrases).`,
        beforeSummary: `count=${beforeCount}`,
        afterSummary: `count=${cleaned.length}`,
        createdAtIso: new Date(now()).toISOString(),
      };
      auditEvents.push(aud);
      return Promise.resolve({
        teamSlug: team.slug,
        blockedTopics: [...cleaned],
        blockedTopicsVersion: team.blockedTopicsVersion,
        audit: aud,
      });
    },
    getPrivacyLens(params) {
      const team = teamMeta.get(params.teamId);
      const events = (options.getTraceEvents?.() ?? []).filter(
        (e) => e.teamId === params.teamId,
      );
      return Promise.resolve(
        aggregatePrivacyLensFromEvents({
          teamSlug: params.teamSlug,
          teamName: params.teamName,
          routeKey: params.routeKey,
          fromIso: params.fromIso,
          toIso: params.toIso,
          events,
          droppedEventCount: params.droppedEventCount,
          blockedTopics: team?.blockedTopics ?? [],
          blockedTopicsVersion: team?.blockedTopicsVersion ?? 1,
          canEditBlockedTopics: params.canEditBlockedTopics,
          isSimulated: params.isSimulated,
        }),
      );
    },
  };
}

/**
 * Production PostgreSQL-backed RoutingStudioStore using immutable revisions,
 * advisory/row-level optimistic concurrency, and transactional audit entries.
 */
export function createPostgresRoutingStudioStore(pool: Pool): RoutingStudioStore {
  return {
    async listRoutes(params) {
      const teamIds =
        params.authorizedTeamIds === "all" ? null : params.authorizedTeamIds;
      const res = await pool.query<{
        team_id: string;
        slug: string;
        name: string;
        environment: string;
        route_key: string;
        version: number;
        policy: RoutingPolicyId;
        default_provider: ProviderId;
        default_model: string;
        allowed_models: RouteDeploymentConfig[];
      }>(
        `SELECT t.id AS team_id, t.slug, t.name, t.environment,
                r.route_key, r.version, r.policy, r.default_provider, r.default_model, r.allowed_models
         FROM route_snapshots r
         INNER JOIN teams t ON t.id = r.team_id
         WHERE r.is_active = true
           AND ($1::text[] IS NULL OR t.id = ANY($1::text[]))
         ORDER BY t.name ASC, r.route_key ASC`,
        [teamIds],
      );
      return res.rows.map((r) => ({
        teamId: r.team_id,
        teamSlug: r.slug,
        teamName: r.name,
        environment: r.environment,
        routeKey: r.route_key,
        activeVersion: r.version,
        policy: r.policy,
        defaultProvider: r.default_provider,
        defaultModel: r.default_model,
        deploymentCount: Array.isArray(r.allowed_models)
          ? r.allowed_models.filter((d) => d.enabled !== false).length
          : 0,
        canPublish: params.canPublishForTeam(r.slug),
      }));
    },
    async getRouteBundle(params) {
      const tRes = await pool.query<{
        id: string;
        slug: string;
        name: string;
        environment: string;
        blocked_topics: string[];
        blocked_topics_version: number;
      }>(
        `SELECT id, slug, name, environment, blocked_topics, blocked_topics_version
         FROM teams WHERE slug = $1 LIMIT 1`,
        [params.teamSlug],
      );
      const t = tRes.rows[0];
      if (!t) return null;
      const rRes = await pool.query<{
        id: string;
        team_id: string;
        route_key: string;
        version: number;
        policy: RoutingPolicyId;
        default_provider: ProviderId;
        default_model: string;
        allowed_models: RouteDeploymentConfig[];
        is_active: boolean;
        published_by_login: string | null;
        rolled_back_from_version: number | null;
        change_summary: string | null;
        created_at: Date;
      }>(
        `SELECT * FROM route_snapshots
         WHERE team_id = $1 AND route_key = $2
         ORDER BY version DESC`,
        [t.id, params.routeKey],
      );
      if (rRes.rows.length === 0) return null;
      const revisions: RouteRevisionRecord[] = rRes.rows.map((row) => ({
        id: row.id,
        teamId: row.team_id,
        teamSlug: t.slug,
        routeKey: row.route_key,
        version: row.version,
        policy: row.policy,
        defaultProvider: row.default_provider,
        defaultModel: row.default_model,
        deployments: Array.isArray(row.allowed_models)
          ? row.allowed_models.map((d, idx) => ({
              provider: d.provider,
              model: d.model,
              enabled: d.enabled !== false,
              priority: typeof d.priority === "number" ? d.priority : idx,
              ...(d.capabilities ? { capabilities: d.capabilities } : {}),
            }))
          : [],
        isActive: row.is_active,
        publishedByLogin: row.published_by_login,
        rolledBackFromVersion: row.rolled_back_from_version,
        changeSummary: row.change_summary,
        createdAtIso: row.created_at.toISOString(),
      }));
      const active = revisions.find((r) => r.isActive) ?? revisions[0];
      if (!active) return null;
      return {
        team: {
          id: t.id,
          slug: t.slug,
          name: t.name,
          environment: t.environment,
          blockedTopics: Array.isArray(t.blocked_topics) ? t.blocked_topics : [],
          blockedTopicsVersion: t.blocked_topics_version,
        },
        activeRevision: active,
        revisions,
      };
    },
    async getActiveRouteSnapshot(teamId, routeKey) {
      const res = await pool.query<{
        team_id: string;
        slug: string;
        route_key: string;
        version: number;
        policy: RoutingPolicyId;
        default_provider: ProviderId;
        default_model: string;
        allowed_models: RouteDeploymentConfig[];
        blocked_topics: string[];
        blocked_topics_version: number;
      }>(
        `SELECT r.team_id, t.slug, r.route_key, r.version, r.policy,
                r.default_provider, r.default_model, r.allowed_models,
                t.blocked_topics, t.blocked_topics_version
         FROM route_snapshots r
         INNER JOIN teams t ON t.id = r.team_id
         WHERE r.team_id = $1 AND r.route_key = $2 AND r.is_active = true
         LIMIT 1`,
        [teamId, routeKey],
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        teamId: r.team_id,
        teamSlug: r.slug,
        routeKey: r.route_key,
        version: r.version,
        policy: r.policy,
        defaultProvider: r.default_provider,
        defaultModel: r.default_model,
        deployments: Array.isArray(r.allowed_models)
          ? r.allowed_models.map((d, idx) => ({
              provider: d.provider,
              model: d.model,
              enabled: d.enabled !== false,
              priority: typeof d.priority === "number" ? d.priority : idx,
              ...(d.capabilities ? { capabilities: d.capabilities } : {}),
            }))
          : [],
        blockedTopics: Array.isArray(r.blocked_topics) ? r.blocked_topics : [],
        blockedTopicsVersion: r.blocked_topics_version,
      };
    },
    async publishRoute(input) {
      if (!VALID_POLICIES.has(input.policy)) {
        throw new TeamAdminError(400, "invalid_policy", "Unknown routing policy.");
      }
      const deployments = normalizeAndValidateDeployments({
        deployments: input.deployments,
        approvedCatalog: input.approvedCatalog,
        configuredProviders: input.configuredProviders,
      });
      const primary =
        deployments.find(
          (d) => d.enabled !== false && input.configuredProviders.has(d.provider),
        ) ?? deployments[0];
      if (!primary) {
        throw new TeamAdminError(400, "no_usable_deployment", "No usable deployment available.");
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const cur = await client.query<{
          team_id: string;
          version: number;
          policy: RoutingPolicyId;
          default_provider: ProviderId;
          default_model: string;
        }>(
          `SELECT r.team_id, r.version, r.policy, r.default_provider, r.default_model
           FROM route_snapshots r
           INNER JOIN teams t ON t.id = r.team_id
           WHERE t.slug = $1 AND r.route_key = $2 AND r.is_active = true
           FOR UPDATE`,
          [input.teamSlug, input.routeKey],
        );
        const active = cur.rows[0];
        if (!active) throw new TeamAdminError(404, "route_not_found", "Route not found.");
        if (active.version !== input.expectedVersion) {
          throw new TeamAdminError(
            409,
            "stale_version",
            `Route changed concurrently (expected v${input.expectedVersion}, active v${active.version}).`,
          );
        }
        const maxRes = await client.query<{ mv: number }>(
          `SELECT COALESCE(MAX(version), 0)::int AS mv FROM route_snapshots WHERE team_id = $1 AND route_key = $2`,
          [active.team_id, input.routeKey],
        );
        const nextVersion = (maxRes.rows[0]?.mv ?? active.version) + 1;
        await client.query(
          `UPDATE route_snapshots SET is_active = false WHERE team_id = $1 AND route_key = $2 AND is_active = true`,
          [active.team_id, input.routeKey],
        );
        const id = `rev_${randomUUID()}`;
        const summary =
          input.changeSummary?.trim() ||
          `Published policy=${input.policy} (${deployments.filter((d) => d.enabled !== false).length} active deployments)`;
        const ins = await client.query<{ created_at: Date }>(
          `INSERT INTO route_snapshots (
             id, team_id, route_key, version, default_provider, default_model, policy,
             allowed_models, is_active, published_by_user_id, published_by_login, change_summary
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,true,$9,$10,$11)
           RETURNING created_at`,
          [
            id,
            active.team_id,
            input.routeKey,
            nextVersion,
            primary.provider,
            primary.model,
            input.policy,
            JSON.stringify(deployments),
            input.actor.userId,
            input.actor.login,
            summary,
          ],
        );
        await client.query(
          `INSERT INTO admin_audit_events (
             id, team_id, actor_user_id, actor_login, action, summary, before_summary, after_summary
           ) VALUES ($1,$2,$3,$4,'route_published',$5,$6,$7)`,
          [
            `aud_${randomUUID()}`,
            active.team_id,
            input.actor.userId,
            input.actor.login,
            `Published route "${input.routeKey}" v${nextVersion} (policy: ${input.policy}).`,
            `v${active.version}: policy=${active.policy}, primary=${active.default_provider}:${active.default_model}`,
            `v${nextVersion}: policy=${input.policy}, primary=${primary.provider}:${primary.model}`,
          ],
        );
        await client.query("COMMIT");
        return {
          id,
          teamId: active.team_id,
          teamSlug: input.teamSlug,
          routeKey: input.routeKey,
          version: nextVersion,
          policy: input.policy,
          defaultProvider: primary.provider,
          defaultModel: primary.model,
          deployments,
          isActive: true,
          publishedByLogin: input.actor.login,
          rolledBackFromVersion: null,
          changeSummary: summary,
          createdAtIso: (ins.rows[0]?.created_at ?? new Date()).toISOString(),
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    async rollbackRoute(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const cur = await client.query<{
          team_id: string;
          version: number;
          policy: RoutingPolicyId;
        }>(
          `SELECT r.team_id, r.version, r.policy
           FROM route_snapshots r
           INNER JOIN teams t ON t.id = r.team_id
           WHERE t.slug = $1 AND r.route_key = $2 AND r.is_active = true
           FOR UPDATE`,
          [input.teamSlug, input.routeKey],
        );
        const active = cur.rows[0];
        if (!active) throw new TeamAdminError(404, "route_not_found", "Route not found.");
        if (active.version !== input.expectedVersion) {
          throw new TeamAdminError(
            409,
            "stale_version",
            `Route changed concurrently (expected v${input.expectedVersion}, active v${active.version}).`,
          );
        }
        const targetRes = await client.query<{
          policy: RoutingPolicyId;
          default_provider: ProviderId;
          default_model: string;
          allowed_models: RouteDeploymentConfig[];
        }>(
          `SELECT policy, default_provider, default_model, allowed_models
           FROM route_snapshots WHERE team_id = $1 AND route_key = $2 AND version = $3 LIMIT 1`,
          [active.team_id, input.routeKey, input.targetVersion],
        );
        const target = targetRes.rows[0];
        if (!target) {
          throw new TeamAdminError(404, "revision_not_found", `Revision v${input.targetVersion} not found.`);
        }
        const maxRes = await client.query<{ mv: number }>(
          `SELECT COALESCE(MAX(version), 0)::int AS mv FROM route_snapshots WHERE team_id = $1 AND route_key = $2`,
          [active.team_id, input.routeKey],
        );
        const nextVersion = (maxRes.rows[0]?.mv ?? active.version) + 1;
        await client.query(
          `UPDATE route_snapshots SET is_active = false WHERE team_id = $1 AND route_key = $2 AND is_active = true`,
          [active.team_id, input.routeKey],
        );
        const id = `rev_${randomUUID()}`;
        const summary = `Rolled back to snapshot from v${input.targetVersion}`;
        const ins = await client.query<{ created_at: Date }>(
          `INSERT INTO route_snapshots (
             id, team_id, route_key, version, default_provider, default_model, policy,
             allowed_models, is_active, published_by_user_id, published_by_login,
             rolled_back_from_version, change_summary
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,true,$9,$10,$11,$12)
           RETURNING created_at`,
          [
            id,
            active.team_id,
            input.routeKey,
            nextVersion,
            target.default_provider,
            target.default_model,
            target.policy,
            JSON.stringify(target.allowed_models),
            input.actor.userId,
            input.actor.login,
            input.targetVersion,
            summary,
          ],
        );
        await client.query(
          `INSERT INTO admin_audit_events (
             id, team_id, actor_user_id, actor_login, action, summary, before_summary, after_summary
           ) VALUES ($1,$2,$3,$4,'route_rolled_back',$5,$6,$7)`,
          [
            `aud_${randomUUID()}`,
            active.team_id,
            input.actor.userId,
            input.actor.login,
            `Rolled back route "${input.routeKey}" to v${input.targetVersion} (created immutable v${nextVersion}).`,
            `v${active.version}: policy=${active.policy}`,
            `v${nextVersion}: policy=${target.policy} (from v${input.targetVersion})`,
          ],
        );
        await client.query("COMMIT");
        return {
          id,
          teamId: active.team_id,
          teamSlug: input.teamSlug,
          routeKey: input.routeKey,
          version: nextVersion,
          policy: target.policy,
          defaultProvider: target.default_provider,
          defaultModel: target.default_model,
          deployments: target.allowed_models,
          isActive: true,
          publishedByLogin: input.actor.login,
          rolledBackFromVersion: input.targetVersion,
          changeSummary: summary,
          createdAtIso: (ins.rows[0]?.created_at ?? new Date()).toISOString(),
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    async updateBlockedTopics(input) {
      const cleaned = Array.from(
        new Set(
          input.blockedTopics
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && t.length <= 200),
        ),
      ).slice(0, 100);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const cur = await client.query<{
          id: string;
          name: string;
          blocked_topics: string[];
          blocked_topics_version: number;
        }>(
          `SELECT id, name, blocked_topics, blocked_topics_version FROM teams WHERE slug = $1 FOR UPDATE`,
          [input.teamSlug],
        );
        const t = cur.rows[0];
        if (!t) throw new TeamAdminError(404, "team_not_found", "Team not found.");
        if (t.blocked_topics_version !== input.expectedVersion) {
          throw new TeamAdminError(
            409,
            "stale_version",
            `Blocked topics changed concurrently (expected v${input.expectedVersion}, current v${t.blocked_topics_version}).`,
          );
        }
        const nextVersion = t.blocked_topics_version + 1;
        await client.query(
          `UPDATE teams SET blocked_topics = $2::jsonb, blocked_topics_version = $3 WHERE id = $1`,
          [t.id, JSON.stringify(cleaned), nextVersion],
        );
        const audId = `aud_${randomUUID()}`;
        const summary = `Updated team-wide blocked topics for ${t.name} (v${nextVersion}, ${cleaned.length} literal phrases).`;
        const ins = await client.query<{ created_at: Date }>(
          `INSERT INTO admin_audit_events (
             id, team_id, actor_user_id, actor_login, action, summary, before_summary, after_summary
           ) VALUES ($1,$2,$3,$4,'blocked_topics_updated',$5,$6,$7)
           RETURNING created_at`,
          [
            audId,
            t.id,
            input.actor.userId,
            input.actor.login,
            summary,
            `count=${Array.isArray(t.blocked_topics) ? t.blocked_topics.length : 0}`,
            `count=${cleaned.length}`,
          ],
        );
        await client.query("COMMIT");
        return {
          teamSlug: input.teamSlug,
          blockedTopics: cleaned,
          blockedTopicsVersion: nextVersion,
          audit: {
            id: audId,
            teamId: t.id,
            actorUserId: input.actor.userId,
            actorLogin: input.actor.login,
            action: "blocked_topics_updated",
            summary,
            beforeSummary: `count=${Array.isArray(t.blocked_topics) ? t.blocked_topics.length : 0}`,
            afterSummary: `count=${cleaned.length}`,
            createdAtIso: (ins.rows[0]?.created_at ?? new Date()).toISOString(),
          },
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    async getPrivacyLens(params) {
      const tRes = await pool.query<{
        blocked_topics: string[];
        blocked_topics_version: number;
      }>(
        `SELECT blocked_topics, blocked_topics_version FROM teams WHERE id = $1 LIMIT 1`,
        [params.teamId],
      );
      const t = tRes.rows[0];
      const evRes = await pool.query<{
        route_key: string | null;
        started_at: Date;
        redaction_counts: Partial<Record<RedactionCategory, number>>;
        policy_decision: TraceEventV2["policyDecision"] | null;
        error_code: string | null;
        schema_validation_status: TraceEventV2["schemaValidationStatus"] | null;
      }>(
        `SELECT route_key, started_at, redaction_counts, policy_decision, error_code, schema_validation_status
         FROM trace_requests
         WHERE team_id = $1 AND started_at >= $2::timestamptz AND started_at < $3::timestamptz
           AND COALESCE(route_key, 'default') = $4`,
        [params.teamId, params.fromIso, params.toIso, params.routeKey],
      );
      const events = evRes.rows.map(
        (r) =>
          ({
            schemaVersion: 2,
            eventId: "",
            requestId: "",
            teamId: params.teamId,
            teamSlug: params.teamSlug,
            route: "/v1/chat/completions",
            routeKey: r.route_key,
            environment: "production",
            requestedModel: "",
            routingPolicy: "",
            routingReason: null,
            startedAtIso: r.started_at.toISOString(),
            finishedAtIso: r.started_at.toISOString(),
            totalDurationMs: 0,
            gatewayStatus: "delivered",
            finishReason: null,
            errorCode: r.error_code,
            streamed: false,
            usedFallback: false,
            finalProvider: null,
            cacheDecision: "bypassed_disabled",
            cacheEligible: false,
            redactionCounts: r.redaction_counts,
            promptTokens: null,
            completionTokens: null,
            totalTokens: null,
            costMicroInr: null,
            usagePending: false,
            ...(r.policy_decision ? { policyDecision: r.policy_decision } : {}),
            ...(r.schema_validation_status
              ? { schemaValidationStatus: r.schema_validation_status }
              : {}),
            attempts: [],
          }) satisfies TraceEventV2,
      );
      return aggregatePrivacyLensFromEvents({
        teamSlug: params.teamSlug,
        teamName: params.teamName,
        routeKey: params.routeKey,
        fromIso: params.fromIso,
        toIso: params.toIso,
        events,
        droppedEventCount: params.droppedEventCount,
        blockedTopics: Array.isArray(t?.blocked_topics) ? t.blocked_topics : [],
        blockedTopicsVersion: t?.blocked_topics_version ?? 1,
        canEditBlockedTopics: params.canEditBlockedTopics,
        isSimulated: params.isSimulated,
      });
    },
  };
}
