import {
  formatDuration,
  formatIstTime,
  parseAndNormalizeTraceEvent,
  providerDisplayName,
  type ActivityOutcomeFilter,
  type ActivityWindow,
  type AnyTraceEvent,
  type AttemptKind,
  type FinalValidationStatus,
  type PolicyDecision,
  type ProviderAttempt,
  type ProviderId,
  type RedactionCategory,
  type RedactionSummaryItem,
  type SchemaValidationStatus,
  type TraceEventV2,
  type TraceRecord,
} from "@veyra/contracts";
import type { Pool } from "pg";
import { matchesOutcomeFilter, matchesProviderFilter } from "./overview.js";
import type { AllowedModelEntry } from "./schema.js";

export interface TeamRecord {
  id: string;
  slug: string;
  name: string;
  environment: string;
}

export interface AuthenticatedKeyRecord {
  keyId: string;
  teamId: string;
  teamSlug: string;
  teamName: string;
  environment: string;
  defaultProvider: ProviderId;
  defaultModel: string;
  policy?: "default" | "cheapest" | "fastest" | "best_quality";
  allowedModels: readonly AllowedModelEntry[];
  rpmLimit?: number | null;
  tokenBudget?: number | null;
  budgetMicroInr?: number | null;
  blockedTopics?: readonly string[];
  expiresAtIso?: string | null;
  /** Internal trusted scopes (ordinary app keys leave empty/undefined). */
  keyScopes?: readonly ("eval_runner" | "prompt_agent")[];
}

export interface TraceReadOptions {
  sinceIso?: string;
  untilIso?: string;
  limit?: number;
  cursor?: string;
  outcome?: ActivityOutcomeFilter;
  provider?: ProviderId | "all";
  providerMode?: "final" | "attempted";
  /** Optional named route filter ("all", "unknown" for legacy null route_key, or exact key). */
  routeKey?: string;
  sort?: "time_desc" | "duration_desc" | "cost_desc";
}

export interface TraceStore {
  upsertTraceEvent(event: AnyTraceEvent): Promise<{ inserted: boolean }>;
  listActivity(
    teamId: string,
    teamMeta: Pick<TeamRecord, "name" | "environment">,
    options?: TraceReadOptions,
  ): Promise<ActivityWindow>;
  listActivityAcrossTeams?(
    teams: readonly TeamRecord[],
    options?: TraceReadOptions,
  ): Promise<ActivityWindow>;
  getTrace(
    teamId: string,
    teamName: string,
    requestId: string,
  ): Promise<TraceRecord | null>;
}

const REDACTION_LABELS: Record<RedactionCategory, string> = {
  phone: "Phone number",
  email: "Email address",
  aadhaar: "Aadhaar number",
  pan: "PAN number",
};

function toRedactionItems(
  counts: Partial<Record<RedactionCategory, number>>,
): RedactionSummaryItem[] {
  const items: RedactionSummaryItem[] = [];
  for (const category of ["phone", "email", "aadhaar", "pan"] as const) {
    const count = counts[category] ?? 0;
    if (count > 0) {
      items.push({ category, count, label: REDACTION_LABELS[category] });
    }
  }
  return items;
}

function toEnvironmentLabel(env: string): TraceRecord["environment"] {
  switch (env.toLowerCase()) {
    case "production":
      return "Production";
    case "staging":
      return "Staging";
    case "sandbox":
      return "Sandbox";
    default:
      return "Local";
  }
}

function normalizeEvent(event: AnyTraceEvent): TraceEventV2 {
  if (event.schemaVersion === 2) {
    return {
      ...event,
      attempts: [...event.attempts].sort(
        (a, b) => a.ordinal - b.ordinal || a.attemptId.localeCompare(b.attemptId),
      ),
    };
  }
  const normalized = parseAndNormalizeTraceEvent(event);
  if (!normalized) {
    throw new Error("Invalid trace event payload.");
  }
  return normalized;
}

export function traceEventToRecord(
  rawEvent: AnyTraceEvent,
  teamName: string,
): TraceRecord {
  const event = normalizeEvent(rawEvent);
  const { timeOnlyIst, timestampIst } = formatIstTime(event.startedAtIso);

  const attempts: ProviderAttempt[] = event.attempts.map((a) => {
    const out: ProviderAttempt = {
      id: a.attemptId,
      ordinal: a.ordinal,
      provider: a.provider,
      model: a.model,
      statusCode: a.statusCode,
      durationMs: a.durationMs,
      isFallback: a.isFallback,
      synthetic: a.synthetic,
      outcome: a.outcome,
    };
    if (a.timeToFirstTokenMs !== null) {
      out.timeToFirstTokenMs = a.timeToFirstTokenMs;
    }
    if (a.attemptKind) {
      out.attemptKind = a.attemptKind;
    }
    const notes: string[] = [];
    if (a.attemptKind === "repair") {
      notes.push("Schema repair attempt");
    } else if (a.attemptKind === "retry") {
      notes.push("Transport retry");
    } else if (a.attemptKind === "fallback") {
      notes.push("Provider fallback");
    }
    if (a.synthetic) {
      notes.push("Synthetic fault injected");
    }
    if (a.errorCode) {
      notes.push(`Error code: ${a.errorCode}`);
    }
    if (notes.length > 0) {
      out.note = notes.join(" · ");
    }
    return out;
  });

  const lastAttempt = attempts[attempts.length - 1] ?? null;
  const finalProvider = event.finalProvider ?? lastAttempt?.provider ?? null;
  const finalModel = lastAttempt?.model ?? event.requestedModel;

  const redactionItems = toRedactionItems(event.redactionCounts);
  const totalRedacted = redactionItems.reduce((sum, r) => sum + r.count, 0);

  const gatewayStatusDetail =
    event.gatewayStatus === "delivered"
      ? event.usedFallback
        ? `Recovered in ${formatDuration(event.totalDurationMs)}`
        : `Delivered in ${formatDuration(event.totalDurationMs)}`
      : event.gatewayStatus === "interrupted"
        ? `Interrupted after ${formatDuration(event.totalDurationMs)}`
        : `Failed (${event.errorCode ?? "gateway_error"})`;

  const providerLabel = finalProvider
    ? providerDisplayName(finalProvider)
    : "No provider";
  const shortLabel = event.streamed
    ? "Streamed completion"
    : "Chat completion";
  const title =
    event.gatewayStatus === "delivered"
      ? event.usedFallback
        ? `${shortLabel} recovered via ${providerLabel}`
        : `${shortLabel} via ${providerLabel}`
      : event.gatewayStatus === "interrupted"
        ? `Stream interrupted after ${formatDuration(event.totalDurationMs)}`
        : `Request failed before completion (${event.errorCode ?? "error"})`;

  const privacyParts: string[] = [];
  if (attempts.length === 0) {
    privacyParts.push("Request terminated before any provider attempt.");
  } else {
    privacyParts.push(
      `Executed ${attempts.length} ordered ${attempts.length === 1 ? "attempt" : "attempts"} ending with ${providerLabel} (${finalModel}).`,
    );
  }
  if (event.routingReason) {
    privacyParts.push(event.routingReason);
  }
  if (totalRedacted > 0) {
    privacyParts.push(
      `Redacted ${redactionItems.map((i) => `${i.count} ${i.label.toLowerCase()}`).join(", ")} before inference and storage.`,
    );
  } else {
    privacyParts.push("No configured PII patterns detected.");
  }

  const record: TraceRecord = {
    id: event.requestId,
    sessionId: event.requestId,
    teamId: event.teamId,
    team: teamName,
    environment: toEnvironmentLabel(event.environment),
    route: event.route,
    title,
    shortLabel,
    promptName: event.promptName ?? null,
    promptVersion:
      event.promptVersion !== undefined && event.promptVersion !== null
        ? `v${event.promptVersion}`
        : null,
    promptDigest: event.promptDigest ?? null,
    timestampIst,
    timeOnlyIst,
    isoTimestamp: event.startedAtIso,
    routingPolicy: event.routingPolicy,
    gatewayStatus: event.gatewayStatus,
    gatewayStatusDetail,
    totalDurationMs: event.totalDurationMs,
    attempts,
    usedFallback: event.usedFallback,
    finalProvider,
    model: finalModel,
    streamed: event.streamed,
    finishReason: event.finishReason,
    errorCode: event.errorCode,
    promptTokens: event.promptTokens,
    completionTokens: event.completionTokens,
    totalTokens: event.totalTokens,
    costMicroInr: event.costMicroInr,
    usagePending: event.usagePending,
    redactedCategories: redactionItems,
    cacheDecision: event.cacheDecision,
    cacheEligible: event.cacheEligible,
    outcomeVerdict: "unverified",
    outcomeLabel: "Unverified",
    outcomeHeadline: "Outcome · Unverified",
    outcomeSummary:
      "No application-level assertion or tool receipt is attached to this gateway trace.",
    routingPrivacySummary: privacyParts.join(" "),
    isSyntheticFixture: false,
  };
  if (event.routingReason) {
    record.routingReason = event.routingReason;
  }
  if (event.costStatus) {
    record.costStatus = event.costStatus;
  }
  if (event.limitResetAtIso !== undefined) {
    record.limitResetAtIso = event.limitResetAtIso;
  }
  if (event.policyDecision !== undefined) {
    record.policyDecision = event.policyDecision;
  }
  if (event.policyCode !== undefined) {
    record.policyCode = event.policyCode;
  }
  if (event.schemaValidationStatus !== undefined) {
    record.schemaValidationStatus = event.schemaValidationStatus;
  }
  if (event.repairAttempted !== undefined) {
    record.repairAttempted = event.repairAttempted;
  }
  if (event.repairCostMicroInr !== undefined) {
    record.repairCostMicroInr = event.repairCostMicroInr;
  }
  if (event.repairDurationMs !== undefined) {
    record.repairDurationMs = event.repairDurationMs;
  }
  if (event.finalValidationStatus !== undefined) {
    record.finalValidationStatus = event.finalValidationStatus;
  }
  if (event.routeKey !== undefined) {
    record.routeKey = event.routeKey;
  }
  if (event.routeVersion !== undefined) {
    record.routeVersion = event.routeVersion;
  }
  if (event.cacheSimilarity !== undefined) record.cacheSimilarity = event.cacheSimilarity;
  if (event.cacheThreshold !== undefined) record.cacheThreshold = event.cacheThreshold;
  if (event.cacheAgeMs !== undefined) record.cacheAgeMs = event.cacheAgeMs;
  if (event.cacheExpiresAtIso !== undefined) record.cacheExpiresAtIso = event.cacheExpiresAtIso;
  if (event.cacheReason !== undefined) record.cacheReason = event.cacheReason;
  if (event.cacheSourceRevision !== undefined) record.cacheSourceRevision = event.cacheSourceRevision;
  return record;
}

export function createMemoryTraceStore(): TraceStore {
  const byEventId = new Set<string>();
  const requestsByTeam = new Map<string, Map<string, TraceEventV2>>();

  return {
    upsertTraceEvent(rawEvent) {
      const event = normalizeEvent(rawEvent);
      if (byEventId.has(event.eventId)) {
        return Promise.resolve({ inserted: false });
      }
      byEventId.add(event.eventId);
      let teamMap = requestsByTeam.get(event.teamId);
      if (!teamMap) {
        teamMap = new Map();
        requestsByTeam.set(event.teamId, teamMap);
      }
      teamMap.set(event.requestId, event);
      return Promise.resolve({ inserted: true });
    },
    listActivity(teamId, teamMeta, options) {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
      const teamMap = requestsByTeam.get(teamId);
      const all = teamMap ? Array.from(teamMap.values()) : [];
      const sinceMs = options?.sinceIso ? Date.parse(options.sinceIso) : null;
      const untilMs = options?.untilIso ? Date.parse(options.untilIso) : null;

      const filtered = all
        .filter((ev) => {
          const ts = Date.parse(ev.startedAtIso);
          if (sinceMs !== null && Number.isFinite(sinceMs) && ts < sinceMs) {
            return false;
          }
          if (untilMs !== null && Number.isFinite(untilMs) && ts >= untilMs) {
            return false;
          }
          if (
            options?.outcome &&
            !matchesOutcomeFilter(ev, options.outcome)
          ) {
            return false;
          }
          if (
            options?.provider &&
            !matchesProviderFilter(
              ev,
              options.provider,
              options.providerMode ?? "final",
            )
          ) {
            return false;
          }
          if (options?.routeKey && options.routeKey !== "all") {
            const evRoute = ev.routeKey ?? null;
            if (options.routeKey === "unknown") {
              if (evRoute !== null) return false;
            } else if (evRoute !== options.routeKey) {
              return false;
            }
          }
          return true;
        })
        .sort((a, b) => {
          if (options?.sort === "duration_desc") {
            return (
              b.totalDurationMs - a.totalDurationMs ||
              b.startedAtIso.localeCompare(a.startedAtIso)
            );
          }
          if (options?.sort === "cost_desc") {
            return (
              (b.costMicroInr ?? -1) - (a.costMicroInr ?? -1) ||
              b.startedAtIso.localeCompare(a.startedAtIso)
            );
          }
          return (
            b.startedAtIso.localeCompare(a.startedAtIso) ||
            b.requestId.localeCompare(a.requestId)
          );
        });

      const offsetRaw = options?.cursor ? Number(options.cursor) : 0;
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
      const isTruncated = filtered.length > offset + limit;
      const slice = filtered.slice(offset, offset + limit);
      const nextCursor = isTruncated ? String(offset + limit) : null;
      const providers = Array.from(
        new Set(
          slice
            .map((e) => e.finalProvider)
            .filter((p): p is ProviderId => p !== null),
        ),
      );

      return Promise.resolve({
        teamLabel: teamMeta.name,
        routeLabel: "Gateway",
        intervalLabel:
          slice.length > 0
            ? `Showing ${offset + 1}–${offset + slice.length} of ${filtered.length}`
            : "Bounded local interval",
        environmentLabel: toEnvironmentLabel(teamMeta.environment),
        promptVersionLabel: null,
        availableProviders: providers,
        coverageLabel: isTruncated
          ? `Showing ${offset + 1}–${offset + slice.length} of ${filtered.length} recorded requests`
          : `Showing ${slice.length} recorded ${slice.length === 1 ? "request" : "requests"} · async trace ingestion`,
        isTruncated,
        nextCursor,
        totalCount: filtered.length,
        isSampleData: false,
        requests: slice.map((e) => traceEventToRecord(e, teamMeta.name)),
        lastUpdatedIso: new Date().toISOString(),
      });
    },
    listActivityAcrossTeams(teams, options) {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
      const offsetRaw = options?.cursor ? Number(options.cursor) : 0;
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
      const teamNameById = new Map(teams.map((t) => [t.id, t.name]));
      const sinceMs = options?.sinceIso ? Date.parse(options.sinceIso) : null;
      const untilMs = options?.untilIso ? Date.parse(options.untilIso) : null;

      const combined: TraceEventV2[] = [];
      for (const t of teams) {
        const teamMap = requestsByTeam.get(t.id);
        if (!teamMap) continue;
        for (const ev of teamMap.values()) {
          const ts = Date.parse(ev.startedAtIso);
          if (sinceMs !== null && Number.isFinite(sinceMs) && ts < sinceMs) continue;
          if (untilMs !== null && Number.isFinite(untilMs) && ts >= untilMs) continue;
          if (options?.outcome && !matchesOutcomeFilter(ev, options.outcome)) continue;
          if (
            options?.provider &&
            !matchesProviderFilter(ev, options.provider, options.providerMode ?? "final")
          ) {
            continue;
          }
          if (options?.routeKey && options.routeKey !== "all") {
            const evRoute = ev.routeKey ?? null;
            if (options.routeKey === "unknown") {
              if (evRoute !== null) continue;
            } else if (evRoute !== options.routeKey) {
              continue;
            }
          }
          combined.push(ev);
        }
      }

      combined.sort((a, b) => {
        if (options?.sort === "duration_desc") {
          return (
            b.totalDurationMs - a.totalDurationMs ||
            b.startedAtIso.localeCompare(a.startedAtIso) ||
            a.teamId.localeCompare(b.teamId) ||
            b.requestId.localeCompare(a.requestId)
          );
        }
        if (options?.sort === "cost_desc") {
          return (
            (b.costMicroInr ?? -1) - (a.costMicroInr ?? -1) ||
            b.startedAtIso.localeCompare(a.startedAtIso) ||
            a.teamId.localeCompare(b.teamId) ||
            b.requestId.localeCompare(a.requestId)
          );
        }
        return (
          b.startedAtIso.localeCompare(a.startedAtIso) ||
          a.teamId.localeCompare(b.teamId) ||
          b.requestId.localeCompare(a.requestId)
        );
      });

      const isTruncated = combined.length > offset + limit;
      const slice = combined.slice(offset, offset + limit);
      const nextCursor = isTruncated ? String(offset + limit) : null;
      const providers = Array.from(
        new Set(
          slice
            .map((e) => e.finalProvider)
            .filter((p): p is ProviderId => p !== null),
        ),
      );
      const envLabel = teams[0] ? toEnvironmentLabel(teams[0].environment) : "Local";

      return Promise.resolve({
        teamLabel: "All teams",
        routeLabel: "Gateway",
        intervalLabel:
          slice.length > 0
            ? `Showing ${offset + 1}–${offset + slice.length} of ${combined.length}`
            : "Bounded local interval",
        environmentLabel: envLabel,
        promptVersionLabel: null,
        availableProviders: providers,
        coverageLabel: isTruncated
          ? `Showing ${offset + 1}–${offset + slice.length} of ${combined.length} authorized requests`
          : `Showing ${combined.length} authorized ${combined.length === 1 ? "request" : "requests"} · async trace ingestion`,
        isTruncated,
        nextCursor,
        totalCount: combined.length,
        isSampleData: false,
        requests: slice.map((e) =>
          traceEventToRecord(e, teamNameById.get(e.teamId) ?? e.teamSlug),
        ),
        lastUpdatedIso: new Date().toISOString(),
      });
    },
    getTrace(teamId, teamName, requestId) {
      const teamMap = requestsByTeam.get(teamId);
      const ev = teamMap?.get(requestId);
      if (!ev) return Promise.resolve(null);
      return Promise.resolve(traceEventToRecord(ev, teamName));
    },
  };
}

interface TraceRequestRow {
  team_id: string;
  request_id: string;
  event_id: string;
  route: string;
  route_key?: string | null;
  route_version?: number | null;
  prompt_name?: string | null;
  prompt_version?: number | null;
  prompt_digest?: string | null;
  environment: string;
  requested_model: string;
  routing_policy: string;
  routing_reason: string | null;
  used_fallback: boolean;
  final_provider: ProviderId | null;
  started_at: Date;
  finished_at: Date;
  total_duration_ms: number;
  gateway_status: TraceEventV2["gatewayStatus"];
  finish_reason: string | null;
  error_code: string | null;
  streamed: boolean;
  cache_decision: TraceEventV2["cacheDecision"];
  cache_eligible: boolean;
  cache_similarity?: number | null;
  cache_threshold?: number | null;
  cache_age_ms?: number | null;
  cache_expires_at?: Date | null;
  cache_reason?: string | null;
  cache_source_revision?: string | null;
  redaction_counts: Partial<Record<RedactionCategory, number>>;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_micro_inr: number | null;
  usage_pending: boolean;
  cost_status?: TraceEventV2["costStatus"];
  limit_reset_at?: Date | null;
  policy_decision?: PolicyDecision | null;
  policy_code?: string | null;
  schema_validation_status?: SchemaValidationStatus | null;
  repair_attempted?: boolean;
  repair_cost_micro_inr?: number | null;
  repair_duration_ms?: number | null;
  final_validation_status?: FinalValidationStatus | null;
}

interface TraceAttemptRow {
  id: string;
  team_id: string;
  request_id: string;
  ordinal: number;
  provider: ProviderId;
  model: string;
  status_code: number;
  duration_ms: number;
  time_to_first_token_ms: number | null;
  is_fallback: boolean;
  synthetic: boolean;
  attempt_kind?: AttemptKind | null;
  outcome: ProviderAttempt["outcome"];
  error_code: string | null;
}

function rowToTraceRecord(
  row: TraceRequestRow,
  attemptRows: readonly TraceAttemptRow[],
  teamName: string,
): TraceRecord {
  const ordered = [...attemptRows].sort(
    (a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id),
  );
  const ev: TraceEventV2 = {
    schemaVersion: 2,
    eventId: row.event_id,
    requestId: row.request_id,
    teamId: row.team_id,
    teamSlug: "",
    route: row.route,
    ...(row.route_key !== undefined ? { routeKey: row.route_key } : {}),
    ...(row.route_version !== undefined ? { routeVersion: row.route_version } : {}),
    ...(row.prompt_name !== undefined ? { promptName: row.prompt_name } : {}),
    ...(row.prompt_version !== undefined ? { promptVersion: row.prompt_version } : {}),
    ...(row.prompt_digest !== undefined ? { promptDigest: row.prompt_digest } : {}),
    environment: row.environment as TraceEventV2["environment"],
    requestedModel: row.requested_model,
    routingPolicy: row.routing_policy,
    routingReason: row.routing_reason ?? null,
    startedAtIso: row.started_at.toISOString(),
    finishedAtIso: row.finished_at.toISOString(),
    totalDurationMs: row.total_duration_ms,
    gatewayStatus: row.gateway_status,
    finishReason: row.finish_reason,
    errorCode: row.error_code,
    streamed: row.streamed,
    usedFallback: row.used_fallback,
    finalProvider: row.final_provider ?? ordered[ordered.length - 1]?.provider ?? null,
    cacheDecision: row.cache_decision,
    cacheEligible: row.cache_eligible,
    ...(row.cache_similarity !== undefined ? { cacheSimilarity: row.cache_similarity } : {}),
    ...(row.cache_threshold !== undefined ? { cacheThreshold: row.cache_threshold } : {}),
    ...(row.cache_age_ms !== undefined ? { cacheAgeMs: row.cache_age_ms } : {}),
    ...(row.cache_expires_at !== undefined
      ? { cacheExpiresAtIso: row.cache_expires_at ? row.cache_expires_at.toISOString() : null }
      : {}),
    ...(row.cache_reason !== undefined ? { cacheReason: row.cache_reason } : {}),
    ...(row.cache_source_revision !== undefined
      ? { cacheSourceRevision: row.cache_source_revision }
      : {}),
    redactionCounts: row.redaction_counts,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    costMicroInr: row.cost_micro_inr,
    usagePending: row.usage_pending,
    ...(row.cost_status ? { costStatus: row.cost_status } : {}),
    ...(row.limit_reset_at !== undefined
      ? { limitResetAtIso: row.limit_reset_at ? row.limit_reset_at.toISOString() : null }
      : {}),
    ...(row.policy_decision ? { policyDecision: row.policy_decision } : {}),
    ...(row.policy_code !== undefined ? { policyCode: row.policy_code } : {}),
    ...(row.schema_validation_status
      ? { schemaValidationStatus: row.schema_validation_status }
      : {}),
    ...(row.repair_attempted !== undefined
      ? { repairAttempted: row.repair_attempted }
      : {}),
    ...(row.repair_cost_micro_inr !== undefined
      ? { repairCostMicroInr: row.repair_cost_micro_inr }
      : {}),
    ...(row.repair_duration_ms !== undefined
      ? { repairDurationMs: row.repair_duration_ms }
      : {}),
    ...(row.final_validation_status
      ? { finalValidationStatus: row.final_validation_status }
      : {}),
    attempts: ordered.map((att) => ({
      attemptId: att.id,
      ordinal: att.ordinal,
      provider: att.provider,
      model: att.model,
      statusCode: att.status_code,
      durationMs: att.duration_ms,
      timeToFirstTokenMs: att.time_to_first_token_ms,
      outcome: att.outcome,
      errorCode: att.error_code,
      isFallback: att.is_fallback,
      synthetic: att.synthetic,
      ...(att.attempt_kind ? { attemptKind: att.attempt_kind } : {}),
    })),
  };
  return traceEventToRecord(ev, teamName);
}

export function createPostgresTraceStore(pool: Pool): TraceStore {
  return {
    async upsertTraceEvent(rawEvent) {
      const event = normalizeEvent(rawEvent);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const insertRes = await client.query(
          `INSERT INTO trace_requests (
            team_id, request_id, event_id, route, environment,
            requested_model, routing_policy, routing_reason, used_fallback, final_provider,
            started_at, finished_at, total_duration_ms, gateway_status, finish_reason, error_code,
            streamed, cache_decision, cache_eligible, redaction_counts,
            prompt_tokens, completion_tokens, total_tokens, cost_micro_inr, usage_pending,
            cost_status, limit_reset_at,
            policy_decision, policy_code, schema_validation_status,
            repair_attempted, repair_cost_micro_inr, repair_duration_ms, final_validation_status,
            route_key, route_version,
            prompt_name, prompt_version, prompt_digest,
            cache_similarity, cache_threshold, cache_age_ms,
            cache_expires_at, cache_reason, cache_source_revision
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10,
            $11, $12, $13, $14, $15, $16,
            $17, $18, $19, $20::jsonb,
            $21, $22, $23, $24, $25,
            $26, $27,
            $28, $29, $30,
            $31, $32, $33, $34,
            $35, $36,
            $37, $38, $39,
            $40, $41, $42, $43, $44, $45
          )
          ON CONFLICT (event_id) DO NOTHING
          RETURNING request_id`,
          [
            event.teamId,
            event.requestId,
            event.eventId,
            event.route,
            event.environment,
            event.requestedModel,
            event.routingPolicy,
            event.routingReason,
            event.usedFallback,
            event.finalProvider,
            event.startedAtIso,
            event.finishedAtIso,
            Math.max(0, Math.round(event.totalDurationMs)),
            event.gatewayStatus,
            event.finishReason,
            event.errorCode,
            event.streamed,
            event.cacheDecision,
            event.cacheEligible,
            JSON.stringify(event.redactionCounts),
            event.promptTokens,
            event.completionTokens,
            event.totalTokens,
            event.costMicroInr,
            event.usagePending,
            event.costStatus ?? (event.usagePending ? "pending" : event.costMicroInr === 0 ? "confirmed_zero" : "settled"),
            event.limitResetAtIso ?? null,
            event.policyDecision ?? null,
            event.policyCode ?? null,
            event.schemaValidationStatus ?? null,
            event.repairAttempted ?? false,
            event.repairCostMicroInr ?? null,
            event.repairDurationMs ?? null,
            event.finalValidationStatus ?? null,
            event.routeKey ?? null,
            event.routeVersion ?? null,
            event.promptName ?? null,
            event.promptVersion ?? null,
            event.promptDigest ?? null,
            event.cacheSimilarity ?? null,
            event.cacheThreshold ?? null,
            event.cacheAgeMs ?? null,
            event.cacheExpiresAtIso ?? null,
            event.cacheReason ?? null,
            event.cacheSourceRevision ?? null,
          ],
        );

        const inserted = (insertRes.rowCount ?? 0) > 0;
        if (inserted) {
          for (const attempt of event.attempts) {
            await client.query(
              `INSERT INTO trace_attempts (
                id, team_id, request_id, ordinal, provider, model,
                status_code, duration_ms, time_to_first_token_ms,
                is_fallback, synthetic, attempt_kind, outcome, error_code
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
              ON CONFLICT (id) DO NOTHING`,
              [
                attempt.attemptId,
                event.teamId,
                event.requestId,
                attempt.ordinal,
                attempt.provider,
                attempt.model,
                attempt.statusCode,
                Math.max(0, Math.round(attempt.durationMs)),
                attempt.timeToFirstTokenMs !== null
                  ? Math.max(0, Math.round(attempt.timeToFirstTokenMs))
                  : null,
                attempt.isFallback,
                attempt.synthetic,
                attempt.attemptKind ?? null,
                attempt.outcome,
                attempt.errorCode,
              ],
            );
          }
        }

        await client.query("COMMIT");
        return { inserted };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async listActivity(teamId, teamMeta, options) {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
      const outcome = options?.outcome ?? "all";
      const provider = options?.provider ?? "all";
      const providerMode = options?.providerMode ?? "final";
      const orderBy =
        options?.sort === "duration_desc"
          ? "total_duration_ms DESC, started_at DESC"
          : options?.sort === "cost_desc"
            ? "COALESCE(cost_micro_inr, -1) DESC, started_at DESC"
            : "started_at DESC, request_id DESC";
      const res = await pool.query<TraceRequestRow>(
        `SELECT * FROM trace_requests
         WHERE team_id = $1
           AND ($2::timestamptz IS NULL OR started_at >= $2::timestamptz)
           AND ($3::timestamptz IS NULL OR started_at < $3::timestamptz)
           AND (
             $5::text = 'all'
             OR ($5 = 'delivered_direct' AND gateway_status = 'delivered' AND used_fallback = false)
             OR ($5 = 'recovered_fallback' AND gateway_status = 'delivered' AND used_fallback = true)
             OR ($5 = 'failed_interrupted' AND gateway_status <> 'delivered')
             OR ($5 = 'blocked_topic' AND (policy_decision = 'blocked_topic' OR error_code = 'blocked_topic_policy'))
             OR ($5 = 'schema_repaired' AND schema_validation_status = 'invalid_repaired')
             OR ($5 = 'schema_failed' AND schema_validation_status = 'invalid_failed')
           )
           AND (
             $6::text = 'all'
             OR ($7::text = 'final' AND final_provider = $6)
             OR ($7::text = 'attempted' AND EXISTS (
               SELECT 1 FROM trace_attempts ta
               WHERE ta.team_id = trace_requests.team_id
                 AND ta.request_id = trace_requests.request_id
                 AND ta.provider = $6
             ))
           )
           AND (
             $8::text = 'all'
             OR ($8 = 'unknown' AND route_key IS NULL)
             OR route_key = $8
           )
         ORDER BY ${orderBy}
         LIMIT $4`,
        [
          teamId,
          options?.sinceIso ?? null,
          options?.untilIso ?? null,
          limit + 1,
          outcome,
          provider,
          providerMode,
          options?.routeKey ?? "all",
        ],
      );

      const isTruncated = res.rows.length > limit;
      const rows = res.rows.slice(0, limit);
      const requestIds = rows.map((r) => r.request_id);

      const attemptsByRequest = new Map<string, TraceAttemptRow[]>();
      if (requestIds.length > 0) {
        const attRes = await pool.query<TraceAttemptRow>(
          `SELECT * FROM trace_attempts
           WHERE team_id = $1 AND request_id = ANY($2::text[])
           ORDER BY ordinal ASC, id ASC`,
          [teamId, requestIds],
        );
        for (const att of attRes.rows) {
          const list = attemptsByRequest.get(att.request_id) ?? [];
          list.push(att);
          attemptsByRequest.set(att.request_id, list);
        }
      }

      const records = rows.map((row) =>
        rowToTraceRecord(
          row,
          attemptsByRequest.get(row.request_id) ?? [],
          teamMeta.name,
        ),
      );

      const providers = Array.from(
        new Set(
          records
            .map((r) => r.finalProvider)
            .filter((p): p is ProviderId => p !== null),
        ),
      );

      return {
        teamLabel: teamMeta.name,
        routeLabel: "Gateway",
        intervalLabel:
          records.length > 0
            ? `Latest ${records.length} recorded`
            : "Bounded local interval",
        environmentLabel: toEnvironmentLabel(teamMeta.environment),
        promptVersionLabel: null,
        availableProviders: providers,
        coverageLabel: isTruncated
          ? `Showing latest ${limit} recorded requests (older rows truncated)`
          : `Showing ${records.length} recorded ${records.length === 1 ? "request" : "requests"} · async trace ingestion`,
        isTruncated,
        isSampleData: false,
        requests: records,
        lastUpdatedIso: new Date().toISOString(),
      };
    },

    async listActivityAcrossTeams(teams, options) {
      const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
      const offsetRaw = options?.cursor ? Number(options.cursor) : 0;
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
      const teamIds = teams.map((t) => t.id);
      if (teamIds.length === 0) {
        return {
          teamLabel: "All teams",
          routeLabel: "Gateway",
          intervalLabel: "Bounded local interval",
          environmentLabel: "Local",
          promptVersionLabel: null,
          availableProviders: [],
          coverageLabel: "Showing 0 authorized requests",
          isTruncated: false,
          nextCursor: null,
          totalCount: 0,
          isSampleData: false,
          requests: [],
          lastUpdatedIso: new Date().toISOString(),
        };
      }
      const teamNameById = new Map(teams.map((t) => [t.id, t.name]));
      const outcome = options?.outcome ?? "all";
      const provider = options?.provider ?? "all";
      const providerMode = options?.providerMode ?? "final";
      const orderBy =
        options?.sort === "duration_desc"
          ? "total_duration_ms DESC, started_at DESC, team_id ASC, request_id DESC"
          : options?.sort === "cost_desc"
            ? "COALESCE(cost_micro_inr, -1) DESC, started_at DESC, team_id ASC, request_id DESC"
            : "started_at DESC, team_id ASC, request_id DESC";

      const countRes = await pool.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM trace_requests
         WHERE team_id = ANY($1::text[])
           AND ($2::timestamptz IS NULL OR started_at >= $2::timestamptz)
           AND ($3::timestamptz IS NULL OR started_at < $3::timestamptz)
           AND (
             $4::text = 'all'
             OR ($4 = 'delivered_direct' AND gateway_status = 'delivered' AND used_fallback = false)
             OR ($4 = 'recovered_fallback' AND gateway_status = 'delivered' AND used_fallback = true)
             OR ($4 = 'failed_interrupted' AND gateway_status <> 'delivered')
             OR ($4 = 'blocked_topic' AND (policy_decision = 'blocked_topic' OR error_code = 'blocked_topic_policy'))
             OR ($4 = 'schema_repaired' AND schema_validation_status = 'invalid_repaired')
             OR ($4 = 'schema_failed' AND schema_validation_status = 'invalid_failed')
           )
           AND (
             $5::text = 'all'
             OR ($6::text = 'final' AND final_provider = $5)
             OR ($6::text = 'attempted' AND EXISTS (
               SELECT 1 FROM trace_attempts ta
               WHERE ta.team_id = trace_requests.team_id
                 AND ta.request_id = trace_requests.request_id
                 AND ta.provider = $5
             ))
           )
           AND (
             $7::text = 'all'
             OR ($7 = 'unknown' AND route_key IS NULL)
             OR route_key = $7
           )`,
        [teamIds, options?.sinceIso ?? null, options?.untilIso ?? null, outcome, provider, providerMode, options?.routeKey ?? "all"],
      );
      const totalCount = Number(countRes.rows[0]?.total ?? 0);

      const res = await pool.query<TraceRequestRow>(
        `SELECT * FROM trace_requests
         WHERE team_id = ANY($1::text[])
           AND ($2::timestamptz IS NULL OR started_at >= $2::timestamptz)
           AND ($3::timestamptz IS NULL OR started_at < $3::timestamptz)
           AND (
             $4::text = 'all'
             OR ($4 = 'delivered_direct' AND gateway_status = 'delivered' AND used_fallback = false)
             OR ($4 = 'recovered_fallback' AND gateway_status = 'delivered' AND used_fallback = true)
             OR ($4 = 'failed_interrupted' AND gateway_status <> 'delivered')
             OR ($4 = 'blocked_topic' AND (policy_decision = 'blocked_topic' OR error_code = 'blocked_topic_policy'))
             OR ($4 = 'schema_repaired' AND schema_validation_status = 'invalid_repaired')
             OR ($4 = 'schema_failed' AND schema_validation_status = 'invalid_failed')
           )
           AND (
             $5::text = 'all'
             OR ($6::text = 'final' AND final_provider = $5)
             OR ($6::text = 'attempted' AND EXISTS (
               SELECT 1 FROM trace_attempts ta
               WHERE ta.team_id = trace_requests.team_id
                 AND ta.request_id = trace_requests.request_id
                 AND ta.provider = $5
             ))
           )
           AND (
             $9::text = 'all'
             OR ($9 = 'unknown' AND route_key IS NULL)
             OR route_key = $9
           )
         ORDER BY ${orderBy}
         LIMIT $7 OFFSET $8`,
        [teamIds, options?.sinceIso ?? null, options?.untilIso ?? null, outcome, provider, providerMode, limit + 1, offset, options?.routeKey ?? "all"],
      );

      const isTruncated = res.rows.length > limit;
      const rows = res.rows.slice(0, limit);
      const attemptsByKey = new Map<string, TraceAttemptRow[]>();
      if (rows.length > 0) {
        const reqIds = Array.from(new Set(rows.map((r) => r.request_id)));
        const attRes = await pool.query<TraceAttemptRow>(
          `SELECT * FROM trace_attempts
           WHERE team_id = ANY($1::text[]) AND request_id = ANY($2::text[])
           ORDER BY ordinal ASC, id ASC`,
          [teamIds, reqIds],
        );
        for (const att of attRes.rows) {
          const k = `${att.team_id}:${att.request_id}`;
          const list = attemptsByKey.get(k) ?? [];
          list.push(att);
          attemptsByKey.set(k, list);
        }
      }

      const records = rows.map((row) =>
        rowToTraceRecord(
          row,
          attemptsByKey.get(`${row.team_id}:${row.request_id}`) ?? [],
          teamNameById.get(row.team_id) ?? row.team_id,
        ),
      );
      const providers = Array.from(
        new Set(
          records
            .map((r) => r.finalProvider)
            .filter((p): p is ProviderId => p !== null),
        ),
      );
      return {
        teamLabel: "All teams",
        routeLabel: "Gateway",
        intervalLabel:
          records.length > 0
            ? `Showing ${offset + 1}–${offset + records.length} of ${totalCount}`
            : "Bounded local interval",
        environmentLabel: teams[0] ? toEnvironmentLabel(teams[0].environment) : "Local",
        promptVersionLabel: null,
        availableProviders: providers,
        coverageLabel: isTruncated
          ? `Showing ${offset + 1}–${offset + records.length} of ${totalCount} authorized requests`
          : `Showing ${totalCount} authorized ${totalCount === 1 ? "request" : "requests"} · async trace ingestion`,
        isTruncated,
        nextCursor: isTruncated ? String(offset + limit) : null,
        totalCount,
        isSampleData: false,
        requests: records,
        lastUpdatedIso: new Date().toISOString(),
      };
    },

    async getTrace(teamId, teamName, requestId) {
      const res = await pool.query<TraceRequestRow>(
        `SELECT * FROM trace_requests
         WHERE team_id = $1 AND request_id = $2
         LIMIT 1`,
        [teamId, requestId],
      );
      const row = res.rows[0];
      if (!row) return null;

      const attRes = await pool.query<TraceAttemptRow>(
        `SELECT * FROM trace_attempts
         WHERE team_id = $1 AND request_id = $2
         ORDER BY ordinal ASC, id ASC`,
        [teamId, requestId],
      );
      return rowToTraceRecord(row, attRes.rows, teamName);
    },
  };
}
