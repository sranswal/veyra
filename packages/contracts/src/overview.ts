import type { CacheMetricsSummary } from "./cache.js";

export type WorkspaceRole =
  | "platform_operator"
  | "aggregate_viewer"
  | "team_owner"
  | "team_engineer"
  | "unassigned";

export type OutcomeCategory =
  | "delivered_direct"
  | "recovered_fallback"
  | "failed_interrupted";

export type ActivityOutcomeFilter =
  | "all"
  | "delivered_direct"
  | "recovered_fallback"
  | "failed_interrupted"
  | "blocked_topic"
  | "schema_repaired"
  | "schema_failed";

export interface WorkspaceTeamMembership {
  id: string;
  slug: string;
  name: string;
  environment: string;
  role: Exclude<WorkspaceRole, "unassigned">;
}

export interface WorkspaceCapabilities {
  canViewOverview: boolean;
  canViewAllTeams: boolean;
  canViewPrivateTraces: boolean;
}

export interface WorkspaceSession {
  userId: string;
  login: string;
  displayName: string;
  role: WorkspaceRole;
  authSource: "github_oauth" | "simulation" | "loopback_dev";
  environment: "Local" | "Sandbox" | "Staging" | "Production";
  isSimulated: boolean;
  capabilities: WorkspaceCapabilities;
  teams: readonly WorkspaceTeamMembership[];
}

export interface OverviewBucket {
  startIso: string;
  endIso: string;
  labelIst: string;
  observed: boolean;
  deliveredDirect: number;
  recoveredFallback: number;
  failedInterrupted: number;
  blockedTopic: number;
  schemaRepaired: number;
}

export interface TeamOverviewRow {
  teamId: string;
  teamSlug: string;
  teamName: string;
  environment: string;
  requestCount: number;
  errorCount: number;
  blockedCount: number;
  recoveredCount: number;
  repairedCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  settledMicroInr: number;
  pendingHoldCount: number;
  unpricedAttemptCount: number;
  canOpenTraces: boolean;
}

export interface OverviewResponse {
  scopeLabel: string;
  selectedTeamSlug: string | null;
  environmentLabel: string;
  isSimulated: boolean;
  fromIso: string;
  toIso: string;
  intervalLabelIst: string;
  accountingBasisNote: string;
  hasCoverageGap: boolean;
  coverageNote: string | null;
  droppedEventCount: number;
  totalRequests: number;
  deliveredDirect: number;
  recoveredFallback: number;
  failedInterrupted: number;
  blockedCount: number;
  repairedCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  settledMicroInr: number;
  pendingHoldCount: number;
  unpricedAttemptCount: number;
  /** Optional authoritative semantic-cache hit-rate summary (hits / (hits + misses)). */
  cacheStats?: CacheMetricsSummary;
  buckets: readonly OverviewBucket[];
  teams: readonly TeamOverviewRow[];
  lastUpdatedIso: string;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNullOrNum(v: unknown): v is number | null {
  return v === null || isNum(v);
}

function isStr(v: unknown): v is string {
  return typeof v === "string";
}

function isNullOrStr(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

function isBool(v: unknown): v is boolean {
  return typeof v === "boolean";
}

const VALID_ROLES = new Set<string>([
  "platform_operator",
  "aggregate_viewer",
  "team_owner",
  "team_engineer",
  "unassigned",
]);

export function parseWorkspaceSession(value: unknown): WorkspaceSession | null {
  if (!isObj(value)) return null;
  if (
    !isStr(value.userId) ||
    !isStr(value.login) ||
    !isStr(value.displayName) ||
    !isStr(value.role) ||
    !VALID_ROLES.has(value.role) ||
    !isStr(value.authSource) ||
    !["github_oauth", "simulation", "loopback_dev"].includes(value.authSource) ||
    !isStr(value.environment) ||
    !["Local", "Sandbox", "Staging", "Production"].includes(value.environment) ||
    !isBool(value.isSimulated) ||
    !isObj(value.capabilities) ||
    !Array.isArray(value.teams)
  ) {
    return null;
  }
  const caps = value.capabilities;
  if (
    !isBool(caps.canViewOverview) ||
    !isBool(caps.canViewAllTeams) ||
    !isBool(caps.canViewPrivateTraces)
  ) {
    return null;
  }
  const teams: WorkspaceTeamMembership[] = [];
  for (const raw of value.teams) {
    if (
      !isObj(raw) ||
      !isStr(raw.id) ||
      !isStr(raw.slug) ||
      !isStr(raw.name) ||
      !isStr(raw.environment) ||
      !isStr(raw.role) ||
      !VALID_ROLES.has(raw.role) ||
      raw.role === "unassigned"
    ) {
      return null;
    }
    teams.push({
      id: raw.id,
      slug: raw.slug,
      name: raw.name,
      environment: raw.environment,
      role: raw.role as Exclude<WorkspaceRole, "unassigned">,
    });
  }
  return {
    userId: value.userId,
    login: value.login,
    displayName: value.displayName,
    role: value.role as WorkspaceRole,
    authSource: value.authSource as WorkspaceSession["authSource"],
    environment: value.environment as WorkspaceSession["environment"],
    isSimulated: value.isSimulated,
    capabilities: {
      canViewOverview: caps.canViewOverview,
      canViewAllTeams: caps.canViewAllTeams,
      canViewPrivateTraces: caps.canViewPrivateTraces,
    },
    teams,
  };
}

export function parseOverviewResponse(value: unknown): OverviewResponse | null {
  if (!isObj(value)) return null;
  if (
    !isStr(value.scopeLabel) ||
    !isNullOrStr(value.selectedTeamSlug) ||
    !isStr(value.environmentLabel) ||
    !isBool(value.isSimulated) ||
    !isStr(value.fromIso) ||
    !isStr(value.toIso) ||
    !isStr(value.intervalLabelIst) ||
    !isStr(value.accountingBasisNote) ||
    !isBool(value.hasCoverageGap) ||
    !isNullOrStr(value.coverageNote) ||
    !isNum(value.droppedEventCount) ||
    !isNum(value.totalRequests) ||
    !isNum(value.deliveredDirect) ||
    !isNum(value.recoveredFallback) ||
    !isNum(value.failedInterrupted) ||
    !isNum(value.blockedCount) ||
    !isNum(value.repairedCount) ||
    !isNullOrNum(value.p50Ms) ||
    !isNullOrNum(value.p95Ms) ||
    !isNum(value.settledMicroInr) ||
    !isNum(value.pendingHoldCount) ||
    !isNum(value.unpricedAttemptCount) ||
    !Array.isArray(value.buckets) ||
    !Array.isArray(value.teams) ||
    !isStr(value.lastUpdatedIso)
  ) {
    return null;
  }

  const buckets: OverviewBucket[] = [];
  for (const raw of value.buckets) {
    if (
      !isObj(raw) ||
      !isStr(raw.startIso) ||
      !isStr(raw.endIso) ||
      !isStr(raw.labelIst) ||
      !isBool(raw.observed) ||
      !isNum(raw.deliveredDirect) ||
      !isNum(raw.recoveredFallback) ||
      !isNum(raw.failedInterrupted) ||
      !isNum(raw.blockedTopic) ||
      !isNum(raw.schemaRepaired)
    ) {
      return null;
    }
    buckets.push({
      startIso: raw.startIso,
      endIso: raw.endIso,
      labelIst: raw.labelIst,
      observed: raw.observed,
      deliveredDirect: raw.deliveredDirect,
      recoveredFallback: raw.recoveredFallback,
      failedInterrupted: raw.failedInterrupted,
      blockedTopic: raw.blockedTopic,
      schemaRepaired: raw.schemaRepaired,
    });
  }

  const teams: TeamOverviewRow[] = [];
  for (const raw of value.teams) {
    if (
      !isObj(raw) ||
      !isStr(raw.teamId) ||
      !isStr(raw.teamSlug) ||
      !isStr(raw.teamName) ||
      !isStr(raw.environment) ||
      !isNum(raw.requestCount) ||
      !isNum(raw.errorCount) ||
      !isNum(raw.blockedCount) ||
      !isNum(raw.recoveredCount) ||
      !isNum(raw.repairedCount) ||
      !isNullOrNum(raw.p50Ms) ||
      !isNullOrNum(raw.p95Ms) ||
      !isNum(raw.settledMicroInr) ||
      !isNum(raw.pendingHoldCount) ||
      !isNum(raw.unpricedAttemptCount) ||
      !isBool(raw.canOpenTraces)
    ) {
      return null;
    }
    teams.push({
      teamId: raw.teamId,
      teamSlug: raw.teamSlug,
      teamName: raw.teamName,
      environment: raw.environment,
      requestCount: raw.requestCount,
      errorCount: raw.errorCount,
      blockedCount: raw.blockedCount,
      recoveredCount: raw.recoveredCount,
      repairedCount: raw.repairedCount,
      p50Ms: raw.p50Ms,
      p95Ms: raw.p95Ms,
      settledMicroInr: raw.settledMicroInr,
      pendingHoldCount: raw.pendingHoldCount,
      unpricedAttemptCount: raw.unpricedAttemptCount,
      canOpenTraces: raw.canOpenTraces,
    });
  }

  const rawCache = value.cacheStats;
  const cacheStats =
    isObj(rawCache) &&
    isNum(rawCache.eligibleLookups) &&
    isNum(rawCache.hits) &&
    isNum(rawCache.misses) &&
    isNullOrNum(rawCache.hitRate) &&
    isNum(rawCache.bypassedCount) &&
    isNum(rawCache.unavailableCount) &&
    isNum(rawCache.unknownLegacyCount) &&
    isNum(rawCache.providerCallsAvoided)
      ? {
          eligibleLookups: rawCache.eligibleLookups,
          hits: rawCache.hits,
          misses: rawCache.misses,
          hitRate: rawCache.hitRate,
          bypassedCount: rawCache.bypassedCount,
          unavailableCount: rawCache.unavailableCount,
          unknownLegacyCount: rawCache.unknownLegacyCount,
          providerCallsAvoided: rawCache.providerCallsAvoided,
        }
      : undefined;

  return {
    scopeLabel: value.scopeLabel,
    selectedTeamSlug: value.selectedTeamSlug,
    environmentLabel: value.environmentLabel,
    isSimulated: value.isSimulated,
    fromIso: value.fromIso,
    toIso: value.toIso,
    intervalLabelIst: value.intervalLabelIst,
    accountingBasisNote: value.accountingBasisNote,
    hasCoverageGap: value.hasCoverageGap,
    coverageNote: value.coverageNote,
    droppedEventCount: value.droppedEventCount,
    totalRequests: value.totalRequests,
    deliveredDirect: value.deliveredDirect,
    recoveredFallback: value.recoveredFallback,
    failedInterrupted: value.failedInterrupted,
    blockedCount: value.blockedCount,
    repairedCount: value.repairedCount,
    p50Ms: value.p50Ms,
    p95Ms: value.p95Ms,
    settledMicroInr: value.settledMicroInr,
    pendingHoldCount: value.pendingHoldCount,
    unpricedAttemptCount: value.unpricedAttemptCount,
    ...(cacheStats ? { cacheStats } : {}),
    buckets,
    teams,
    lastUpdatedIso: value.lastUpdatedIso,
  };
}
