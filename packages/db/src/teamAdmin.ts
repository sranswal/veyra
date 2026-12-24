import { randomUUID } from "node:crypto";
import {
  deriveBudgetState,
  type AdminAuditEvent,
  type ApiKeySummary,
  type IssuedApiKeyResponse,
  type ProviderId,
  type RoutingPolicyId,
  type TeamDetailResponse,
  type TeamDirectoryResponse,
  type TeamDirectoryRow,
  type TeamStatementDimension,
} from "@veyra/contracts";
import type { Pool } from "pg";
import { computeKeyDigest, generateApiKey } from "./keys.js";
import type { AuthenticatedKeyRecord, TeamRecord } from "./repository.js";
import type { AllowedModelEntry } from "./schema.js";

export class TeamAdminError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "TeamAdminError";
    this.status = status;
    this.code = code;
  }
}

export interface AdminActor {
  userId: string;
  login: string;
  isPlatformOperator: boolean;
}

export interface LedgerPeriodReading {
  settledMicroInr: number;
  reservedMicroInr: number;
  pendingHoldMicroInr: number;
  spentTokens: number;
  reservedTokens: number;
  pendingHoldTokens: number;
  hasUnpricedActivity: boolean;
  ledgerAvailable: boolean;
}

export interface CreateTeamInput {
  slug: string;
  name: string;
  environment: string;
  ownerUserId: string;
  ownerLogin: string;
  ownerDisplayName: string;
  defaultProvider: ProviderId;
  defaultModel: string;
  policy?: RoutingPolicyId;
  allowedModels: readonly AllowedModelEntry[];
  ceilingMicroInr?: number | null;
  ceilingTokenBudget?: number | null;
  budgetMicroInr?: number | null;
  tokenBudget?: number | null;
  rpmLimit?: number | null;
}

export interface UpdateTeamLimitsInput {
  slug: string;
  expectedVersion: number;
  actor: AdminActor;
  /** Platform operators may set ceilings; owners cannot. */
  ceilingMicroInr?: number | null | undefined;
  ceilingTokenBudget?: number | null | undefined;
  budgetMicroInr?: number | null | undefined;
  tokenBudget?: number | null | undefined;
}

export interface IssueApiKeyInput {
  slug: string;
  label: string;
  rpmLimit: number | null;
  actor: AdminActor;
}

export interface RevokeApiKeyInput {
  slug: string;
  keyId: string;
  actor: AdminActor;
}

export interface TeamAdminStore {
  listTeams(params: {
    authorizedTeamIds: readonly string[] | "all";
    search?: string;
    sort?: "spend" | "name" | "keys";
    page?: number;
    pageSize?: number;
    canCreateTeam: boolean;
    isSimulated: boolean;
  }): Promise<TeamDirectoryResponse>;
  getTeamDetail(params: {
    slug: string;
    includeKeysAndAudit: boolean;
    canEditCeilings: boolean;
    canEditOperatingLimits: boolean;
    canManageKeys: boolean;
    isSimulated: boolean;
  }): Promise<TeamDetailResponse | null>;
  createTeam(input: CreateTeamInput, actor: AdminActor): Promise<TeamRecord>;
  updateLimits(input: UpdateTeamLimitsInput): Promise<TeamDetailResponse>;
  issueKey(input: IssueApiKeyInput): Promise<IssuedApiKeyResponse>;
  revokeKey(input: RevokeApiKeyInput): Promise<ApiKeySummary>;
  listAllTeamRecords(): Promise<TeamRecord[]>;
}

export function getCurrentUtcMonthBoundary(nowMs = Date.now()): {
  periodKey: string;
  startIso: string;
  resetAtIso: string;
  periodBoundaryNote: string;
} {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const periodKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  const startIso = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)).toISOString();
  const resetAtIso = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)).toISOString();
  const fmt = (iso: string) =>
    new Date(iso).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  return {
    periodKey,
    startIso,
    resetAtIso,
    periodBoundaryNote: `UTC billing month (${fmt(startIso)} IST – ${fmt(resetAtIso)} IST). This monthly statement period differs from the Overview rolling interval.`,
  };
}

function buildStatementDimension(params: {
  limit: number | null;
  ceiling: number | null;
  settled: number;
  reserved: number;
  pendingSubset: number;
  ledgerAvailable: boolean;
}): TeamStatementDimension {
  const state = deriveBudgetState({
    limit: params.limit,
    settled: params.settled,
    reserved: params.reserved,
    ledgerAvailable: params.ledgerAvailable,
  });
  const committed = params.settled + params.reserved;
  // Available = limit - settled - total reserved (pendingSubset is ALREADY inside reserved!).
  const available = params.limit === null ? null : params.limit - committed;
  const overageAmount =
    params.limit !== null && committed > params.limit ? committed - params.limit : 0;
  return {
    limit: params.limit,
    ceiling: params.ceiling,
    settled: params.settled,
    reserved: params.reserved,
    pendingSubset: params.pendingSubset,
    available,
    state,
    overageAmount,
  };
}

function validateFiniteCeilingInvariants(params: {
  label: "INR" | "token";
  ceiling: number | null;
  operatingLimit: number | null;
  ceilingChanged: boolean;
  operatingLimitExplicit: boolean;
}): void {
  if (params.ceiling === null) return;
  if (params.operatingLimit === null) {
    throw new TeamAdminError(
      400,
      "ceiling_incompatible_with_operating_limit",
      `Cannot set a finite ${params.label} ceiling (${params.ceiling}) while the operating limit is unlimited. Provide an explicit ${params.label} operating limit <= ${params.ceiling} in the same request.`,
    );
  }
  if (params.operatingLimit > params.ceiling) {
    if (params.ceilingChanged && !params.operatingLimitExplicit) {
      throw new TeamAdminError(
        400,
        "ceiling_incompatible_with_operating_limit",
        `Lowering the ${params.label} ceiling to ${params.ceiling} conflicts with the current operating limit (${params.operatingLimit}). Provide an explicit compatible operating limit <= ${params.ceiling}.`,
      );
    }
    throw new TeamAdminError(
      400,
      "exceeds_platform_ceiling",
      `Operating ${params.label} limit (${params.operatingLimit}) must stay within the platform ceiling (${params.ceiling}).`,
    );
  }
}

export interface MemoryManagedTeam {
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
  allowedModels: readonly AllowedModelEntry[];
  ceilingMicroInr: number | null;
  ceilingTokenBudget: number | null;
  budgetMicroInr: number | null;
  tokenBudget: number | null;
  rpmLimit: number | null;
  blockedTopics: string[];
  version: number;
}

interface MemoryStoredKey {
  id: string;
  teamId: string;
  label: string;
  keyPrefix: string;
  keyDigest: string;
  rpmLimit: number | null;
  revokedAtIso: string | null;
  lastUsedAtIso: string | null;
  createdAtIso: string;
}

export function createMemoryTeamAdminStore(options: {
  pepper: string;
  initialTeams?: readonly MemoryManagedTeam[];
  getLedgerReading: (teamId: string, periodKey: string) => Promise<LedgerPeriodReading>;
  /** Mirror transactional team_owner membership creation into the session store. */
  onTeamOwnerAssigned?: (team: TeamRecord, ownerUserId: string) => void | Promise<void>;
  now?: () => number;
}): TeamAdminStore & {
  authenticateKey: (rawKey: string) => Promise<AuthenticatedKeyRecord | null>;
  markKeyUsed: (keyId: string) => void;
  getTeamBySlug: (slug: string) => MemoryManagedTeam | null;
} {
  const now = options.now ?? (() => Date.now());
  const teams = new Map<string, MemoryManagedTeam>();
  const keys = new Map<string, MemoryStoredKey>();
  const audit: AdminAuditEvent[] = [];

  for (const t of options.initialTeams ?? []) {
    teams.set(t.id, { ...t });
  }

  const findBySlug = (slug: string): MemoryManagedTeam | undefined => {
    for (const t of teams.values()) {
      if (t.slug === slug) return t;
    }
    return undefined;
  };

  const formatKey = (k: MemoryStoredKey): ApiKeySummary => ({
    id: k.id,
    teamId: k.teamId,
    label: k.label,
    keyPrefix: k.keyPrefix,
    rpmLimit: k.rpmLimit,
    status: k.revokedAtIso ? "revoked" : "active",
    lastUsedAtIso: k.lastUsedAtIso,
    lastUsedKnown: true,
    revokedAtIso: k.revokedAtIso,
    createdAtIso: k.createdAtIso,
  });

  const buildDetail = async (
    team: MemoryManagedTeam,
    params: {
      includeKeysAndAudit: boolean;
      canEditCeilings: boolean;
      canEditOperatingLimits: boolean;
      canManageKeys: boolean;
      isSimulated: boolean;
    },
  ): Promise<TeamDetailResponse> => {
    const boundary = getCurrentUtcMonthBoundary(now());
    const ledger = await options.getLedgerReading(team.id, boundary.periodKey);
    const teamKeys = params.includeKeysAndAudit
      ? Array.from(keys.values())
          .filter((k) => k.teamId === team.id)
          .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso))
          .map(formatKey)
      : [];
    const teamAudit = params.includeKeysAndAudit
      ? audit
          .filter((a) => a.teamId === team.id)
          .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso))
      : [];

    return {
      team: {
        id: team.id,
        slug: team.slug,
        name: team.name,
        environment: team.environment,
        ownerUserId: team.ownerUserId,
        ownerLogin: team.ownerLogin,
        ownerDisplayName: team.ownerDisplayName,
        isEvalTeam: team.isEvalTeam,
        expiresAtIso: team.expiresAtIso,
        defaultProvider: team.defaultProvider,
        defaultModel: team.defaultModel,
        policy: team.policy,
        version: team.version,
      },
      periodKey: boundary.periodKey,
      resetAtIso: boundary.resetAtIso,
      periodBoundaryNote: boundary.periodBoundaryNote,
      ledgerAvailable: ledger.ledgerAvailable,
      inr: buildStatementDimension({
        limit: team.budgetMicroInr,
        ceiling: team.ceilingMicroInr,
        settled: ledger.settledMicroInr,
        reserved: ledger.reservedMicroInr,
        pendingSubset: ledger.pendingHoldMicroInr,
        ledgerAvailable: ledger.ledgerAvailable,
      }),
      tokens: buildStatementDimension({
        limit: team.tokenBudget,
        ceiling: team.ceilingTokenBudget,
        settled: ledger.spentTokens,
        reserved: ledger.reservedTokens,
        pendingSubset: ledger.pendingHoldTokens,
        ledgerAvailable: ledger.ledgerAvailable,
      }),
      hasUnpricedActivity: ledger.hasUnpricedActivity,
      permissions: {
        canEditCeilings: params.canEditCeilings,
        canEditOperatingLimits: params.canEditOperatingLimits,
        canManageKeys: params.canManageKeys,
        canViewKeysAndAudit: params.includeKeysAndAudit,
      },
      keys: teamKeys,
      audit: teamAudit,
      isSimulated: params.isSimulated,
    };
  };

  return {
    getTeamBySlug(slug) {
      return findBySlug(slug) ?? null;
    },
    markKeyUsed(keyId) {
      const k = keys.get(keyId);
      if (k) k.lastUsedAtIso = new Date(now()).toISOString();
    },
    authenticateKey(rawKey) {
      const digest = computeKeyDigest(rawKey, options.pepper);
      for (const k of keys.values()) {
        if (k.keyDigest !== digest || k.revokedAtIso !== null) continue;
        const team = teams.get(k.teamId);
        if (!team) return Promise.resolve(null);
        if (team.expiresAtIso && Date.parse(team.expiresAtIso) <= now()) {
          return Promise.resolve(null);
        }
        k.lastUsedAtIso = new Date(now()).toISOString();
        return Promise.resolve({
          keyId: k.id,
          teamId: team.id,
          teamSlug: team.slug,
          teamName: team.name,
          environment: team.environment,
          defaultProvider: team.defaultProvider,
          defaultModel: team.defaultModel,
          policy: team.policy,
          allowedModels: team.allowedModels,
          rpmLimit: k.rpmLimit ?? team.rpmLimit,
          tokenBudget: team.tokenBudget,
          budgetMicroInr: team.budgetMicroInr,
          blockedTopics: team.blockedTopics,
          expiresAtIso: team.expiresAtIso,
        });
      }
      return Promise.resolve(null);
    },
    listAllTeamRecords() {
      return Promise.resolve(
        Array.from(teams.values()).map((t) => ({
          id: t.id,
          slug: t.slug,
          name: t.name,
          environment: t.environment,
        })),
      );
    },
    async listTeams(params) {
      const boundary = getCurrentUtcMonthBoundary(now());
      const pageSize = Math.min(Math.max(params.pageSize ?? 10, 1), 50);
      const page = Math.max(1, params.page ?? 1);
      const search = (params.search ?? "").trim().toLowerCase();

      const allowedSet =
        params.authorizedTeamIds === "all" ? null : new Set(params.authorizedTeamIds);
      const rows: TeamDirectoryRow[] = [];

      for (const t of teams.values()) {
        if (allowedSet && !allowedSet.has(t.id)) continue;
        if (
          search &&
          !t.name.toLowerCase().includes(search) &&
          !t.slug.toLowerCase().includes(search) &&
          !(t.ownerLogin ?? "").toLowerCase().includes(search)
        ) {
          continue;
        }
        const ledger = await options.getLedgerReading(t.id, boundary.periodKey);
        const activeKeyCount = Array.from(keys.values()).filter(
          (k) => k.teamId === t.id && k.revokedAtIso === null,
        ).length;
        rows.push({
          teamId: t.id,
          slug: t.slug,
          name: t.name,
          environment: t.environment,
          ownerLogin: t.ownerLogin,
          ownerDisplayName: t.ownerDisplayName,
          isEvalTeam: t.isEvalTeam,
          expiresAtIso: t.expiresAtIso,
          activeKeyCount,
          periodKey: boundary.periodKey,
          resetAtIso: boundary.resetAtIso,
          settledMicroInr: ledger.settledMicroInr,
          budgetMicroInr: t.budgetMicroInr,
          ceilingMicroInr: t.ceilingMicroInr,
          budgetState: deriveBudgetState({
            limit: t.budgetMicroInr,
            settled: ledger.settledMicroInr,
            reserved: ledger.reservedMicroInr,
            ledgerAvailable: ledger.ledgerAvailable,
          }),
          tokenBudget: t.tokenBudget,
          spentTokens: ledger.spentTokens,
          version: t.version,
        });
      }

      rows.sort((a, b) => {
        if (params.sort === "name") return a.name.localeCompare(b.name);
        if (params.sort === "keys") return b.activeKeyCount - a.activeKeyCount || a.name.localeCompare(b.name);
        return b.settledMicroInr - a.settledMicroInr || a.name.localeCompare(b.name);
      });

      const start = (page - 1) * pageSize;
      return {
        teams: rows.slice(start, start + pageSize),
        totalCount: rows.length,
        page,
        pageSize,
        periodKey: boundary.periodKey,
        resetAtIso: boundary.resetAtIso,
        canCreateTeam: params.canCreateTeam,
        isSimulated: params.isSimulated,
      };
    },
    async getTeamDetail(params) {
      const team = findBySlug(params.slug);
      if (!team) return null;
      return buildDetail(team, params);
    },
    createTeam(input, actor) {
      if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(input.slug)) {
        return Promise.reject(
          new TeamAdminError(400, "invalid_slug", "Team slug must be 2–48 lowercase letters, digits, or hyphens."),
        );
      }
      if (findBySlug(input.slug)) {
        return Promise.reject(
          new TeamAdminError(409, "team_slug_exists", `A team with slug "${input.slug}" already exists.`),
        );
      }
      try {
        validateFiniteCeilingInvariants({
          label: "INR",
          ceiling: input.ceilingMicroInr ?? null,
          operatingLimit: input.budgetMicroInr ?? null,
          ceilingChanged: true,
          operatingLimitExplicit: input.budgetMicroInr !== undefined,
        });
        validateFiniteCeilingInvariants({
          label: "token",
          ceiling: input.ceilingTokenBudget ?? null,
          operatingLimit: input.tokenBudget ?? null,
          ceilingChanged: true,
          operatingLimitExplicit: input.tokenBudget !== undefined,
        });
      } catch (err) {
        return Promise.reject(
          err instanceof Error ? err : new Error(String(err)),
        );
      }
      const id = `team_${randomUUID()}`;
      const team: MemoryManagedTeam = {
        id,
        slug: input.slug,
        name: input.name.trim(),
        environment: input.environment,
        ownerUserId: input.ownerUserId,
        ownerLogin: input.ownerLogin,
        ownerDisplayName: input.ownerDisplayName,
        isEvalTeam: false,
        expiresAtIso: null,
        defaultProvider: input.defaultProvider,
        defaultModel: input.defaultModel,
        policy: input.policy ?? "default",
        allowedModels: input.allowedModels,
        ceilingMicroInr: input.ceilingMicroInr ?? null,
        ceilingTokenBudget: input.ceilingTokenBudget ?? null,
        budgetMicroInr: input.budgetMicroInr ?? null,
        tokenBudget: input.tokenBudget ?? null,
        rpmLimit: input.rpmLimit ?? null,
        blockedTopics: [],
        version: 1,
      };
      teams.set(id, team);
      const record: TeamRecord = {
        id: team.id,
        slug: team.slug,
        name: team.name,
        environment: team.environment,
      };
      const auditEntry: AdminAuditEvent = {
        id: `aud_${randomUUID()}`,
        teamId: id,
        actorUserId: actor.userId,
        actorLogin: actor.login,
        action: "team_created",
        summary: `Created team "${team.name}" (${team.slug}) with owner @${team.ownerLogin ?? "none"} (no API key issued).`,
        beforeSummary: null,
        afterSummary: `budgetMicroInr=${String(team.budgetMicroInr)}, ceilingMicroInr=${String(team.ceilingMicroInr)}`,
        createdAtIso: new Date(now()).toISOString(),
      };
      audit.push(auditEntry);
      if (options.onTeamOwnerAssigned) {
        return Promise.resolve(options.onTeamOwnerAssigned(record, input.ownerUserId))
          .then(() => record)
          .catch((err: unknown) => {
            teams.delete(id);
            const idx = audit.indexOf(auditEntry);
            if (idx >= 0) audit.splice(idx, 1);
            throw err;
          });
      }
      return Promise.resolve(record);
    },
    async updateLimits(input) {
      const team = findBySlug(input.slug);
      if (!team) {
        throw new TeamAdminError(404, "team_not_found", "Team not found.");
      }
      if (team.version !== input.expectedVersion) {
        throw new TeamAdminError(
          409,
          "stale_version",
          `Team limits changed concurrently (expected version ${input.expectedVersion}, current version ${team.version}). Refresh and review before saving.`,
        );
      }

      const nextCeilingInr = input.actor.isPlatformOperator && input.ceilingMicroInr !== undefined
        ? input.ceilingMicroInr
        : team.ceilingMicroInr;
      const nextCeilingTok = input.actor.isPlatformOperator && input.ceilingTokenBudget !== undefined
        ? input.ceilingTokenBudget
        : team.ceilingTokenBudget;

      if (
        !input.actor.isPlatformOperator &&
        (input.ceilingMicroInr !== undefined || input.ceilingTokenBudget !== undefined)
      ) {
        throw new TeamAdminError(403, "forbidden_ceilings", "Only platform operators may edit platform ceilings.");
      }

      const nextBudgetInr = input.budgetMicroInr !== undefined ? input.budgetMicroInr : team.budgetMicroInr;
      const nextBudgetTok = input.tokenBudget !== undefined ? input.tokenBudget : team.tokenBudget;

      validateFiniteCeilingInvariants({
        label: "INR",
        ceiling: nextCeilingInr,
        operatingLimit: nextBudgetInr,
        ceilingChanged: input.actor.isPlatformOperator && input.ceilingMicroInr !== undefined && input.ceilingMicroInr !== team.ceilingMicroInr,
        operatingLimitExplicit: input.budgetMicroInr !== undefined,
      });
      validateFiniteCeilingInvariants({
        label: "token",
        ceiling: nextCeilingTok,
        operatingLimit: nextBudgetTok,
        ceilingChanged: input.actor.isPlatformOperator && input.ceilingTokenBudget !== undefined && input.ceilingTokenBudget !== team.ceilingTokenBudget,
        operatingLimitExplicit: input.tokenBudget !== undefined,
      });

      const beforeSummary = `budgetMicroInr=${String(team.budgetMicroInr)}, tokenBudget=${String(team.tokenBudget)}, ceilingMicroInr=${String(team.ceilingMicroInr)}, ceilingTokenBudget=${String(team.ceilingTokenBudget)}`;
      team.ceilingMicroInr = nextCeilingInr;
      team.ceilingTokenBudget = nextCeilingTok;
      team.budgetMicroInr = nextBudgetInr;
      team.tokenBudget = nextBudgetTok;
      team.version += 1;
      const afterSummary = `budgetMicroInr=${String(team.budgetMicroInr)}, tokenBudget=${String(team.tokenBudget)}, ceilingMicroInr=${String(team.ceilingMicroInr)}, ceilingTokenBudget=${String(team.ceilingTokenBudget)}`;

      audit.push({
        id: `aud_${randomUUID()}`,
        teamId: team.id,
        actorUserId: input.actor.userId,
        actorLogin: input.actor.login,
        action: input.actor.isPlatformOperator && (input.ceilingMicroInr !== undefined || input.ceilingTokenBudget !== undefined)
          ? "ceilings_updated"
          : "limits_updated",
        summary: `Updated limits for ${team.name} (v${team.version}).`,
        beforeSummary,
        afterSummary,
        createdAtIso: new Date(now()).toISOString(),
      });

      return buildDetail(team, {
        includeKeysAndAudit: true,
        canEditCeilings: input.actor.isPlatformOperator,
        canEditOperatingLimits: true,
        canManageKeys: true,
        isSimulated: true,
      });
    },
    issueKey(input) {
      const team = findBySlug(input.slug);
      if (!team) {
        return Promise.reject(new TeamAdminError(404, "team_not_found", "Team not found."));
      }
      const generated = generateApiKey(team.slug, options.pepper);
      const id = `key_${randomUUID()}`;
      const stored: MemoryStoredKey = {
        id,
        teamId: team.id,
        label: input.label.trim(),
        keyPrefix: generated.keyPrefix,
        keyDigest: generated.keyDigest,
        rpmLimit: input.rpmLimit,
        revokedAtIso: null,
        lastUsedAtIso: null,
        createdAtIso: new Date(now()).toISOString(),
      };
      keys.set(id, stored);
      // NEVER log or audit rawKey!
      audit.push({
        id: `aud_${randomUUID()}`,
        teamId: team.id,
        actorUserId: input.actor.userId,
        actorLogin: input.actor.login,
        action: "key_issued",
        summary: `Issued key "${stored.label}" (${stored.keyPrefix}...) with RPM=${String(stored.rpmLimit ?? "default")}.`,
        beforeSummary: null,
        afterSummary: `prefix=${stored.keyPrefix}, rpm=${String(stored.rpmLimit)}`,
        createdAtIso: stored.createdAtIso,
      });
      return Promise.resolve({
        key: formatKey(stored),
        secret: generated.rawKey,
      });
    },
    revokeKey(input) {
      const team = findBySlug(input.slug);
      if (!team) {
        return Promise.reject(new TeamAdminError(404, "team_not_found", "Team not found."));
      }
      const key = keys.get(input.keyId);
      if (!key || key.teamId !== team.id) {
        return Promise.reject(new TeamAdminError(404, "key_not_found", "API key not found for this team."));
      }
      if (!key.revokedAtIso) {
        key.revokedAtIso = new Date(now()).toISOString();
        audit.push({
          id: `aud_${randomUUID()}`,
          teamId: team.id,
          actorUserId: input.actor.userId,
          actorLogin: input.actor.login,
          action: "key_revoked",
          summary: `Revoked key "${key.label}" (${key.keyPrefix}...).`,
          beforeSummary: "status=active",
          afterSummary: "status=revoked",
          createdAtIso: key.revokedAtIso,
        });
      }
      return Promise.resolve(formatKey(key));
    },
  };
}

/**
 * Production PostgreSQL TeamAdminStore using atomic transactions & FOR UPDATE
 * row locking so limit edits cannot race reservations and audit rows commit with mutations.
 */
export function createPostgresTeamAdminStore(
  pool: Pool,
  pepper: string,
): TeamAdminStore {
  return {
    async listAllTeamRecords() {
      const res = await pool.query<TeamRecord>(
        `SELECT id, slug, name, environment FROM teams ORDER BY name ASC`,
      );
      return res.rows;
    },
    async listTeams(params) {
      const boundary = getCurrentUtcMonthBoundary();
      const pageSize = Math.min(Math.max(params.pageSize ?? 10, 1), 50);
      const page = Math.max(1, params.page ?? 1);
      const search = (params.search ?? "").trim();
      const like = search ? `%${search}%` : null;
      const teamIds = params.authorizedTeamIds === "all" ? null : params.authorizedTeamIds;

      const res = await pool.query<{
        id: string;
        slug: string;
        name: string;
        environment: string;
        owner_login: string | null;
        owner_display_name: string | null;
        is_eval_team: boolean;
        expires_at: Date | null;
        active_keys: string;
        spent_micro_inr: string;
        reserved_micro_inr: string;
        budget_micro_inr: string | null;
        ceiling_micro_inr: string | null;
        token_budget: number | null;
        spent_tokens: string;
        version: number;
      }>(
        `SELECT t.id, t.slug, t.name, t.environment,
                u.login AS owner_login, u.display_name AS owner_display_name,
                t.is_eval_team, t.expires_at, t.budget_micro_inr, t.ceiling_micro_inr,
                t.token_budget, t.version,
                (SELECT COUNT(*)::text FROM api_keys k WHERE k.team_id = t.id AND k.revoked_at IS NULL) AS active_keys,
                COALESCE(p.spent_micro_inr, 0)::text AS spent_micro_inr,
                COALESCE(p.reserved_micro_inr, 0)::text AS reserved_micro_inr,
                COALESCE(p.spent_tokens, 0)::text AS spent_tokens
         FROM teams t
         LEFT JOIN users u ON u.id = t.owner_user_id
         LEFT JOIN team_budget_periods p ON p.team_id = t.id AND p.period_key = $1
         WHERE ($2::text[] IS NULL OR t.id = ANY($2::text[]))
           AND ($3::text IS NULL OR t.name ILIKE $3 OR t.slug ILIKE $3 OR COALESCE(u.login, '') ILIKE $3)
         ORDER BY COALESCE(p.spent_micro_inr, 0) DESC, t.name ASC`,
        [boundary.periodKey, teamIds, like],
      );

      const allRows: TeamDirectoryRow[] = res.rows.map((r) => ({
        teamId: r.id,
        slug: r.slug,
        name: r.name,
        environment: r.environment,
        ownerLogin: r.owner_login,
        ownerDisplayName: r.owner_display_name,
        isEvalTeam: r.is_eval_team,
        expiresAtIso: r.expires_at ? r.expires_at.toISOString() : null,
        activeKeyCount: Number(r.active_keys),
        periodKey: boundary.periodKey,
        resetAtIso: boundary.resetAtIso,
        settledMicroInr: Number(r.spent_micro_inr),
        budgetMicroInr: r.budget_micro_inr === null ? null : Number(r.budget_micro_inr),
        ceilingMicroInr: r.ceiling_micro_inr === null ? null : Number(r.ceiling_micro_inr),
        budgetState: deriveBudgetState({
          limit: r.budget_micro_inr === null ? null : Number(r.budget_micro_inr),
          settled: Number(r.spent_micro_inr),
          reserved: Number(r.reserved_micro_inr),
          ledgerAvailable: true,
        }),
        tokenBudget: r.token_budget,
        spentTokens: Number(r.spent_tokens),
        version: r.version,
      }));

      if (params.sort === "name") {
        allRows.sort((a, b) => a.name.localeCompare(b.name));
      } else if (params.sort === "keys") {
        allRows.sort((a, b) => b.activeKeyCount - a.activeKeyCount || a.name.localeCompare(b.name));
      }

      const start = (page - 1) * pageSize;
      return {
        teams: allRows.slice(start, start + pageSize),
        totalCount: allRows.length,
        page,
        pageSize,
        periodKey: boundary.periodKey,
        resetAtIso: boundary.resetAtIso,
        canCreateTeam: params.canCreateTeam,
        isSimulated: params.isSimulated,
      };
    },
    async getTeamDetail(params) {
      const boundary = getCurrentUtcMonthBoundary();
      const tRes = await pool.query<{
        id: string;
        slug: string;
        name: string;
        environment: string;
        owner_user_id: string | null;
        owner_login: string | null;
        owner_display_name: string | null;
        is_eval_team: boolean;
        expires_at: Date | null;
        budget_micro_inr: string | null;
        ceiling_micro_inr: string | null;
        token_budget: number | null;
        ceiling_token_budget: number | null;
        version: number;
        default_provider: ProviderId | null;
        default_model: string | null;
        policy: RoutingPolicyId | null;
      }>(
        `SELECT t.id, t.slug, t.name, t.environment, t.owner_user_id,
                u.login AS owner_login, u.display_name AS owner_display_name,
                t.is_eval_team, t.expires_at, t.budget_micro_inr, t.ceiling_micro_inr,
                t.token_budget, t.ceiling_token_budget, t.version,
                r.default_provider, r.default_model, r.policy
         FROM teams t
         LEFT JOIN users u ON u.id = t.owner_user_id
         LEFT JOIN route_snapshots r ON r.team_id = t.id AND r.route_key = 'default' AND r.is_active = true
         WHERE t.slug = $1
         LIMIT 1`,
        [params.slug],
      );
      const t = tRes.rows[0];
      if (!t) return null;

      const pRes = await pool.query<{
        spent_micro_inr: string;
        reserved_micro_inr: string;
        spent_tokens: string;
        reserved_tokens: string;
      }>(
        `SELECT spent_micro_inr, reserved_micro_inr, spent_tokens, reserved_tokens
         FROM team_budget_periods WHERE team_id = $1 AND period_key = $2`,
        [t.id, boundary.periodKey],
      );
      const hRes = await pool.query<{
        pending_inr: string;
        pending_tok: string;
      }>(
        `SELECT COALESCE(SUM(reserved_micro_inr), 0)::text AS pending_inr,
                COALESCE(SUM(reserved_tokens), 0)::text AS pending_tok
         FROM budget_reservations
         WHERE team_id = $1 AND period_key = $2 AND status = 'pending_hold'`,
        [t.id, boundary.periodKey],
      );
      const uRes = await pool.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM usage_attempts
         WHERE team_id = $1 AND period_key = $2 AND status = 'unpriced'`,
        [t.id, boundary.periodKey],
      );

      const pRow = pRes.rows[0];
      const hRow = hRes.rows[0];

      const keyRows: ApiKeySummary[] = params.includeKeysAndAudit
        ? (
            await pool.query<{
              id: string;
              team_id: string;
              label: string;
              key_prefix: string;
              rpm_limit: number | null;
              revoked_at: Date | null;
              last_used_at: Date | null;
              created_at: Date;
            }>(
              `SELECT id, team_id, label, key_prefix, rpm_limit, revoked_at, last_used_at, created_at
               FROM api_keys WHERE team_id = $1 ORDER BY created_at DESC`,
              [t.id],
            )
          ).rows.map((k) => ({
            id: k.id,
            teamId: k.team_id,
            label: k.label,
            keyPrefix: k.key_prefix,
            rpmLimit: k.rpm_limit,
            status: k.revoked_at ? "revoked" : "active",
            lastUsedAtIso: k.last_used_at ? k.last_used_at.toISOString() : null,
            lastUsedKnown: true,
            revokedAtIso: k.revoked_at ? k.revoked_at.toISOString() : null,
            createdAtIso: k.created_at.toISOString(),
          }))
        : [];

      const auditRows: AdminAuditEvent[] = params.includeKeysAndAudit
        ? (
            await pool.query<{
              id: string;
              team_id: string;
              actor_user_id: string;
              actor_login: string;
              action: AdminAuditEvent["action"];
              summary: string;
              before_summary: string | null;
              after_summary: string | null;
              created_at: Date;
            }>(
              `SELECT id, team_id, actor_user_id, actor_login, action, summary, before_summary, after_summary, created_at
               FROM admin_audit_events WHERE team_id = $1 ORDER BY created_at DESC LIMIT 50`,
              [t.id],
            )
          ).rows.map((a) => ({
            id: a.id,
            teamId: a.team_id,
            actorUserId: a.actor_user_id,
            actorLogin: a.actor_login,
            action: a.action,
            summary: a.summary,
            beforeSummary: a.before_summary,
            afterSummary: a.after_summary,
            createdAtIso: a.created_at.toISOString(),
          }))
        : [];

      return {
        team: {
          id: t.id,
          slug: t.slug,
          name: t.name,
          environment: t.environment,
          ownerUserId: t.owner_user_id,
          ownerLogin: t.owner_login,
          ownerDisplayName: t.owner_display_name,
          isEvalTeam: t.is_eval_team,
          expiresAtIso: t.expires_at ? t.expires_at.toISOString() : null,
          defaultProvider: t.default_provider ?? "openai",
          defaultModel: t.default_model ?? "auto",
          policy: t.policy ?? "default",
          version: t.version,
        },
        periodKey: boundary.periodKey,
        resetAtIso: boundary.resetAtIso,
        periodBoundaryNote: boundary.periodBoundaryNote,
        ledgerAvailable: true,
        inr: buildStatementDimension({
          limit: t.budget_micro_inr === null ? null : Number(t.budget_micro_inr),
          ceiling: t.ceiling_micro_inr === null ? null : Number(t.ceiling_micro_inr),
          settled: Number(pRow?.spent_micro_inr ?? 0),
          reserved: Number(pRow?.reserved_micro_inr ?? 0),
          pendingSubset: Number(hRow?.pending_inr ?? 0),
          ledgerAvailable: true,
        }),
        tokens: buildStatementDimension({
          limit: t.token_budget,
          ceiling: t.ceiling_token_budget,
          settled: Number(pRow?.spent_tokens ?? 0),
          reserved: Number(pRow?.reserved_tokens ?? 0),
          pendingSubset: Number(hRow?.pending_tok ?? 0),
          ledgerAvailable: true,
        }),
        hasUnpricedActivity: Number(uRes.rows[0]?.c ?? 0) > 0,
        permissions: {
          canEditCeilings: params.canEditCeilings,
          canEditOperatingLimits: params.canEditOperatingLimits,
          canManageKeys: params.canManageKeys,
          canViewKeysAndAudit: params.includeKeysAndAudit,
        },
        keys: keyRows,
        audit: auditRows,
        isSimulated: params.isSimulated,
      };
    },
    async createTeam(input, actor) {
      if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(input.slug)) {
        throw new TeamAdminError(400, "invalid_slug", "Team slug must be 2–48 lowercase letters, digits, or hyphens.");
      }
      validateFiniteCeilingInvariants({
        label: "INR",
        ceiling: input.ceilingMicroInr ?? null,
        operatingLimit: input.budgetMicroInr ?? null,
        ceilingChanged: true,
        operatingLimitExplicit: input.budgetMicroInr !== undefined,
      });
      validateFiniteCeilingInvariants({
        label: "token",
        ceiling: input.ceilingTokenBudget ?? null,
        operatingLimit: input.tokenBudget ?? null,
        ceilingChanged: true,
        operatingLimitExplicit: input.tokenBudget !== undefined,
      });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const ownerRes = await client.query<{ id: string; login: string }>(
          `SELECT id, login FROM users WHERE id = $1 LIMIT 1`,
          [input.ownerUserId],
        );
        const ownerRow = ownerRes.rows[0];
        if (!ownerRow) {
          throw new TeamAdminError(400, "owner_not_found", "Assigned team owner does not exist in workspace users.");
        }
        if (ownerRow.login.toLowerCase() !== input.ownerLogin.toLowerCase()) {
          throw new TeamAdminError(409, "identity_conflict", "Owner user ID and login conflict with the stored workspace account.");
        }
        const id = `team_${randomUUID()}`;
        await client.query(
          `INSERT INTO teams (
             id, slug, name, environment, owner_user_id,
             rpm_limit, token_budget, budget_micro_inr,
             ceiling_token_budget, ceiling_micro_inr, version
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1)`,
          [
            id,
            input.slug,
            input.name.trim(),
            input.environment,
            ownerRow.id,
            input.rpmLimit ?? null,
            input.tokenBudget ?? null,
            input.budgetMicroInr ?? null,
            input.ceilingTokenBudget ?? null,
            input.ceilingMicroInr ?? null,
          ],
        );
        // Atomically grant scoped team_owner membership without modifying global_role.
        await client.query(
          `INSERT INTO team_memberships (team_id, user_id, role)
           VALUES ($1, $2, 'team_owner')
           ON CONFLICT (team_id, user_id) DO UPDATE SET role = 'team_owner'`,
          [id, ownerRow.id],
        );
        await client.query(
          `INSERT INTO route_snapshots (
             id, team_id, route_key, version, default_provider, default_model, policy, allowed_models, is_active
           ) VALUES ($1,$2,'default',1,$3,$4,$5,$6::jsonb,true)`,
          [
            randomUUID(),
            id,
            input.defaultProvider,
            input.defaultModel,
            input.policy ?? "default",
            JSON.stringify(input.allowedModels),
          ],
        );
        await client.query(
          `INSERT INTO admin_audit_events (
             id, team_id, actor_user_id, actor_login, action, summary, after_summary
           ) VALUES ($1,$2,$3,$4,'team_created',$5,$6)`,
          [
            `aud_${randomUUID()}`,
            id,
            actor.userId,
            actor.login,
            `Created team "${input.name.trim()}" (${input.slug}) with owner @${ownerRow.login} (no implicit API key).`,
            `budgetMicroInr=${String(input.budgetMicroInr ?? null)}, ceilingMicroInr=${String(input.ceilingMicroInr ?? null)}`,
          ],
        );
        await client.query("COMMIT");
        return {
          id,
          slug: input.slug,
          name: input.name.trim(),
          environment: input.environment,
        };
      } catch (err) {
        await client.query("ROLLBACK");
        if (err instanceof Error && err.message.includes("teams_slug_idx")) {
          throw new TeamAdminError(409, "team_slug_exists", `A team with slug "${input.slug}" already exists.`);
        }
        throw err;
      } finally {
        client.release();
      }
    },
    async updateLimits(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const cur = await client.query<{
          id: string;
          name: string;
          budget_micro_inr: string | null;
          token_budget: number | null;
          ceiling_micro_inr: string | null;
          ceiling_token_budget: number | null;
          version: number;
        }>(
          `SELECT id, name, budget_micro_inr, token_budget, ceiling_micro_inr, ceiling_token_budget, version
           FROM teams WHERE slug = $1 FOR UPDATE`,
          [input.slug],
        );
        const row = cur.rows[0];
        if (!row) {
          throw new TeamAdminError(404, "team_not_found", "Team not found.");
        }
        if (row.version !== input.expectedVersion) {
          throw new TeamAdminError(
            409,
            "stale_version",
            `Team limits changed concurrently (expected version ${input.expectedVersion}, current version ${row.version}).`,
          );
        }
        if (
          !input.actor.isPlatformOperator &&
          (input.ceilingMicroInr !== undefined || input.ceilingTokenBudget !== undefined)
        ) {
          throw new TeamAdminError(403, "forbidden_ceilings", "Only platform operators may edit platform ceilings.");
        }
        const nextCeilingInr = input.actor.isPlatformOperator && input.ceilingMicroInr !== undefined
          ? input.ceilingMicroInr
          : row.ceiling_micro_inr === null ? null : Number(row.ceiling_micro_inr);
        const nextCeilingTok = input.actor.isPlatformOperator && input.ceilingTokenBudget !== undefined
          ? input.ceilingTokenBudget
          : row.ceiling_token_budget;
        const nextBudgetInr = input.budgetMicroInr !== undefined
          ? input.budgetMicroInr
          : row.budget_micro_inr === null ? null : Number(row.budget_micro_inr);
        const nextBudgetTok = input.tokenBudget !== undefined
          ? input.tokenBudget
          : row.token_budget;

        validateFiniteCeilingInvariants({
          label: "INR",
          ceiling: nextCeilingInr,
          operatingLimit: nextBudgetInr,
          ceilingChanged:
            input.actor.isPlatformOperator &&
            input.ceilingMicroInr !== undefined &&
            input.ceilingMicroInr !==
              (row.ceiling_micro_inr === null ? null : Number(row.ceiling_micro_inr)),
          operatingLimitExplicit: input.budgetMicroInr !== undefined,
        });
        validateFiniteCeilingInvariants({
          label: "token",
          ceiling: nextCeilingTok,
          operatingLimit: nextBudgetTok,
          ceilingChanged:
            input.actor.isPlatformOperator &&
            input.ceilingTokenBudget !== undefined &&
            input.ceilingTokenBudget !== row.ceiling_token_budget,
          operatingLimitExplicit: input.tokenBudget !== undefined,
        });

        await client.query(
          `UPDATE teams
           SET budget_micro_inr = $2,
               token_budget = $3,
               ceiling_micro_inr = $4,
               ceiling_token_budget = $5,
               version = version + 1
           WHERE id = $1`,
          [row.id, nextBudgetInr, nextBudgetTok, nextCeilingInr, nextCeilingTok],
        );
        await client.query(
          `INSERT INTO admin_audit_events (
             id, team_id, actor_user_id, actor_login, action, summary, before_summary, after_summary
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            `aud_${randomUUID()}`,
            row.id,
            input.actor.userId,
            input.actor.login,
            input.actor.isPlatformOperator && (input.ceilingMicroInr !== undefined || input.ceilingTokenBudget !== undefined)
              ? "ceilings_updated"
              : "limits_updated",
            `Updated limits for ${row.name} (v${row.version + 1}).`,
            `budgetMicroInr=${String(row.budget_micro_inr)}, tokenBudget=${String(row.token_budget)}`,
            `budgetMicroInr=${String(nextBudgetInr)}, tokenBudget=${String(nextBudgetTok)}`,
          ],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
      const updated = await this.getTeamDetail({
        slug: input.slug,
        includeKeysAndAudit: true,
        canEditCeilings: input.actor.isPlatformOperator,
        canEditOperatingLimits: true,
        canManageKeys: true,
        isSimulated: false,
      });
      if (!updated) throw new TeamAdminError(404, "team_not_found", "Team not found.");
      return updated;
    },
    async issueKey(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tRes = await client.query<{ id: string; slug: string }>(
          `SELECT id, slug FROM teams WHERE slug = $1 LIMIT 1`,
          [input.slug],
        );
        const team = tRes.rows[0];
        if (!team) throw new TeamAdminError(404, "team_not_found", "Team not found.");
        const generated = generateApiKey(team.slug, pepper);
        const id = `key_${randomUUID()}`;
        const createdAtIso = new Date().toISOString();
        await client.query(
          `INSERT INTO api_keys (id, team_id, key_prefix, key_digest, label, rpm_limit)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [id, team.id, generated.keyPrefix, generated.keyDigest, input.label.trim(), input.rpmLimit],
        );
        await client.query(
          `INSERT INTO admin_audit_events (
             id, team_id, actor_user_id, actor_login, action, summary, after_summary
           ) VALUES ($1,$2,$3,$4,'key_issued',$5,$6)`,
          [
            `aud_${randomUUID()}`,
            team.id,
            input.actor.userId,
            input.actor.login,
            `Issued key "${input.label.trim()}" (${generated.keyPrefix}...) with RPM=${String(input.rpmLimit ?? "default")}.`,
            `prefix=${generated.keyPrefix}, rpm=${String(input.rpmLimit)}`,
          ],
        );
        await client.query("COMMIT");
        return {
          key: {
            id,
            teamId: team.id,
            label: input.label.trim(),
            keyPrefix: generated.keyPrefix,
            rpmLimit: input.rpmLimit,
            status: "active",
            lastUsedAtIso: null,
            lastUsedKnown: true,
            revokedAtIso: null,
            createdAtIso,
          },
          secret: generated.rawKey,
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    async revokeKey(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const kRes = await client.query<{
          id: string;
          team_id: string;
          label: string;
          key_prefix: string;
          rpm_limit: number | null;
          revoked_at: Date | null;
          last_used_at: Date | null;
          created_at: Date;
        }>(
          `SELECT k.id, k.team_id, k.label, k.key_prefix, k.rpm_limit, k.revoked_at, k.last_used_at, k.created_at
           FROM api_keys k
           INNER JOIN teams t ON t.id = k.team_id
           WHERE t.slug = $1 AND k.id = $2
           FOR UPDATE`,
          [input.slug, input.keyId],
        );
        const k = kRes.rows[0];
        if (!k) throw new TeamAdminError(404, "key_not_found", "API key not found for this team.");
        let revokedAt = k.revoked_at;
        if (!revokedAt) {
          const upd = await client.query<{ revoked_at: Date }>(
            `UPDATE api_keys SET revoked_at = now() WHERE id = $1 RETURNING revoked_at`,
            [k.id],
          );
          revokedAt = upd.rows[0]?.revoked_at ?? new Date();
          await client.query(
            `INSERT INTO admin_audit_events (
               id, team_id, actor_user_id, actor_login, action, summary, before_summary, after_summary
             ) VALUES ($1,$2,$3,$4,'key_revoked',$5,'status=active','status=revoked')`,
            [
              `aud_${randomUUID()}`,
              k.team_id,
              input.actor.userId,
              input.actor.login,
              `Revoked key "${k.label}" (${k.key_prefix}...).`,
            ],
          );
        }
        await client.query("COMMIT");
        return {
          id: k.id,
          teamId: k.team_id,
          label: k.label,
          keyPrefix: k.key_prefix,
          rpmLimit: k.rpm_limit,
          status: "revoked",
          lastUsedAtIso: k.last_used_at ? k.last_used_at.toISOString() : null,
          lastUsedKnown: true,
          revokedAtIso: revokedAt.toISOString(),
          createdAtIso: k.created_at.toISOString(),
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
