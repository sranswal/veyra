import type { ProviderId, RoutingPolicyId } from "./types.js";

export type BudgetHealthState =
  | "ok"
  | "zero"
  | "exhausted"
  | "overage"
  | "uncapped"
  | "unavailable";

export interface TeamDirectoryRow {
  teamId: string;
  slug: string;
  name: string;
  environment: string;
  ownerLogin: string | null;
  ownerDisplayName: string | null;
  isEvalTeam: boolean;
  expiresAtIso: string | null;
  activeKeyCount: number;
  periodKey: string;
  resetAtIso: string;
  settledMicroInr: number;
  budgetMicroInr: number | null;
  ceilingMicroInr: number | null;
  budgetState: BudgetHealthState;
  tokenBudget: number | null;
  spentTokens: number;
  version: number;
}

export interface TeamDirectoryResponse {
  teams: readonly TeamDirectoryRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  periodKey: string;
  resetAtIso: string;
  canCreateTeam: boolean;
  isSimulated: boolean;
}

export interface TeamStatementDimension {
  limit: number | null;
  ceiling: number | null;
  settled: number;
  /** Total reserved capacity (INCLUDES pendingHoldSubset!). */
  reserved: number;
  /** Uncertain holds — STRICTLY a subset of `reserved`. Never subtract twice! */
  pendingSubset: number;
  /** limit - settled - reserved (null when uncapped). */
  available: number | null;
  state: BudgetHealthState;
  overageAmount: number;
}

export interface ApiKeySummary {
  id: string;
  teamId: string;
  label: string;
  keyPrefix: string;
  rpmLimit: number | null;
  status: "active" | "revoked";
  lastUsedAtIso: string | null;
  lastUsedKnown: boolean;
  revokedAtIso: string | null;
  createdAtIso: string;
}

export interface AdminAuditEvent {
  id: string;
  teamId: string;
  actorUserId: string;
  actorLogin: string;
  action:
    | "team_created"
    | "limits_updated"
    | "ceilings_updated"
    | "key_issued"
    | "key_revoked"
    | "route_published"
    | "route_rolled_back"
    | "blocked_topics_updated";
  summary: string;
  beforeSummary: string | null;
  afterSummary: string | null;
  createdAtIso: string;
}

export interface TeamDetailResponse {
  team: {
    id: string;
    slug: string;
    name: string;
    environment: string;
    ownerUserId: string | null;
    ownerLogin: string | null;
    ownerDisplayName: string | null;
    isEvalTeam: boolean;
    expiresAtIso: string | null;
    defaultProvider: ProviderId;
    defaultModel: string;
    policy: RoutingPolicyId;
    version: number;
  };
  periodKey: string;
  resetAtIso: string;
  periodBoundaryNote: string;
  ledgerAvailable: boolean;
  inr: TeamStatementDimension;
  tokens: TeamStatementDimension;
  hasUnpricedActivity: boolean;
  permissions: {
    canEditCeilings: boolean;
    canEditOperatingLimits: boolean;
    canManageKeys: boolean;
    canViewKeysAndAudit: boolean;
  };
  keys: readonly ApiKeySummary[];
  audit: readonly AdminAuditEvent[];
  isSimulated: boolean;
}

export interface IssuedApiKeyResponse {
  key: ApiKeySummary;
  /** Returned strictly ONCE on initial issuance (Cache-Control: no-store). */
  secret: string;
}

export interface BudgetImpactPreview {
  availableBefore: number | null;
  availableAfter: number | null;
  wouldStopNewTraffic: boolean;
  isReduction: boolean;
  belowCommitments: boolean;
  commitments: number;
}

export function computeBudgetImpact(params: {
  currentLimit: number | null;
  proposedLimit: number | null;
  settled: number;
  reserved: number;
}): BudgetImpactPreview {
  const commitments = params.settled + params.reserved;
  const availableBefore =
    params.currentLimit === null ? null : params.currentLimit - commitments;
  const availableAfter =
    params.proposedLimit === null ? null : params.proposedLimit - commitments;
  const isReduction =
    params.proposedLimit !== null &&
    (params.currentLimit === null || params.proposedLimit < params.currentLimit);
  const wouldStopNewTraffic =
    params.proposedLimit !== null && params.proposedLimit <= commitments;
  const belowCommitments =
    params.proposedLimit !== null && params.proposedLimit < commitments;
  return {
    availableBefore,
    availableAfter,
    wouldStopNewTraffic,
    isReduction,
    belowCommitments,
    commitments,
  };
}

export function deriveBudgetState(params: {
  limit: number | null;
  settled: number;
  reserved: number;
  ledgerAvailable: boolean;
}): BudgetHealthState {
  if (!params.ledgerAvailable) return "unavailable";
  if (params.limit === null) return "uncapped";
  if (params.limit === 0) return "zero";
  const committed = params.settled + params.reserved;
  if (committed > params.limit) return "overage";
  if (committed === params.limit) return "exhausted";
  return "ok";
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNullNum(v: unknown): v is number | null {
  return v === null || isNum(v);
}

function isStr(v: unknown): v is string {
  return typeof v === "string";
}

function isNullStr(v: unknown): v is string | null {
  return v === null || isStr(v);
}

function isBool(v: unknown): v is boolean {
  return typeof v === "boolean";
}

export function parseTeamDirectoryResponse(
  value: unknown,
): TeamDirectoryResponse | null {
  if (!isObj(value)) return null;
  if (
    !Array.isArray(value.teams) ||
    !isNum(value.totalCount) ||
    !isNum(value.page) ||
    !isNum(value.pageSize) ||
    !isStr(value.periodKey) ||
    !isStr(value.resetAtIso) ||
    !isBool(value.canCreateTeam) ||
    !isBool(value.isSimulated)
  ) {
    return null;
  }
  return value as unknown as TeamDirectoryResponse;
}

export function parseTeamDetailResponse(
  value: unknown,
): TeamDetailResponse | null {
  if (!isObj(value)) return null;
  if (
    !isObj(value.team) ||
    !isObj(value.inr) ||
    !isObj(value.tokens) ||
    !isObj(value.permissions) ||
    !Array.isArray(value.keys) ||
    !Array.isArray(value.audit) ||
    !isStr(value.periodKey) ||
    !isStr(value.resetAtIso) ||
    !isBool(value.ledgerAvailable) ||
    !isBool(value.isSimulated)
  ) {
    return null;
  }
  if (!isNullNum(value.inr.available) || !isNum(value.inr.pendingSubset)) {
    return null;
  }
  return value as unknown as TeamDetailResponse;
}

export function parseIssuedApiKeyResponse(
  value: unknown,
): IssuedApiKeyResponse | null {
  if (!isObj(value) || !isObj(value.key) || !isStr(value.secret)) return null;
  if (!isStr(value.key.id) || !isStr(value.key.keyPrefix) || !isStr(value.key.label)) {
    return null;
  }
  if (!isNullStr(value.key.lastUsedAtIso) || !isNullStr(value.key.revokedAtIso)) {
    return null;
  }
  return value as unknown as IssuedApiKeyResponse;
}
