import {
  computeNearestRankPercentile,
  type ActivityOutcomeFilter,
  type CacheMetricsSummary,
  type OverviewBucket,
  type OverviewResponse,
  type ProviderId,
  type TeamOverviewRow,
  type TraceEventV2,
} from "@veyra/contracts";
import type { Pool } from "pg";
import type { TeamRecord } from "./repository.js";

export interface LedgerTeamSnapshot {
  teamId: string;
  settledMicroInr: number;
  pendingHoldCount: number;
  unpricedAttemptCount: number;
}

export interface UnobservedRange {
  fromIso: string;
  toIso: string;
}

export interface OverviewQueryOptions {
  teams: readonly TeamRecord[];
  selectedTeamSlug: string | null;
  scopeLabel: string;
  environmentLabel: string;
  isSimulated: boolean;
  fromIso: string;
  toIso: string;
  bucketCount?: number;
  canOpenTracesForTeam: (teamId: string) => boolean;
  droppedEventCount?: number;
  unobservedRanges?: readonly UnobservedRange[];
  accountingBasisNote?: string;
}

export interface OverviewStore {
  getOverview(options: OverviewQueryOptions): Promise<OverviewResponse>;
}

export interface MemoryOverviewInput {
  teams: readonly TeamRecord[];
  events: readonly TraceEventV2[];
  /** Authoritative ledger usage records independent of trace events. */
  ledgerUsage?: readonly {
    teamId: string;
    attemptId: string;
    occurredAtIso: string;
    status: "settled" | "pending" | "unpriced" | "not_billable";
    costMicroInr: number | null;
  }[];
  /** Authoritative pending holds independent of trace events. */
  pendingHolds?: readonly {
    teamId: string;
    createdAtIso: string;
  }[];
  droppedEventCount?: number;
  unobservedRanges?: readonly UnobservedRange[];
}

function formatIstBucketLabel(iso: string, spanMs: number): string {
  const date = new Date(iso);
  if (spanMs > 3 * 60 * 60 * 1000) {
    return date.toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  return date.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatIstIntervalLabel(fromIso: string, toIso: string): string {
  const fromDate = new Date(fromIso);
  const toDate = new Date(toIso);
  const fromDay = fromDate.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
  });
  const toDay = toDate.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
  });
  const fromTime = fromDate.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
  const toTime = toDate.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
  if (fromDay === toDay) {
    return `${fromDay} · ${fromTime}–${toTime} IST`;
  }
  return `${fromDay} ${fromTime} – ${toDay} ${toTime} IST`;
}

/**
 * Shared authoritative cache metrics computation across memory and PostgreSQL adapters.
 * Acceptance rule: hitRate = hits / (hits + misses) — e.g. 2 hits, 3 misses, 4 bypasses,
 * 1 unavailable -> 40% (2/5). Returns null when eligible denominator is 0.
 */
export function computeCacheMetrics(
  events: readonly Pick<TraceEventV2, "cacheDecision">[],
): CacheMetricsSummary {
  let hits = 0;
  let misses = 0;
  let bypassedCount = 0;
  let unavailableCount = 0;
  let unknownLegacyCount = 0;

  for (const ev of events) {
    switch (ev.cacheDecision) {
      case "hit":
        hits += 1;
        break;
      case "miss":
        misses += 1;
        break;
      case "bypassed_tool_call":
      case "bypassed_pii":
      case "bypassed_disabled":
      case "bypassed_ineligible":
        bypassedCount += 1;
        break;
      case "cache_unavailable":
        unavailableCount += 1;
        break;
      default:
        unknownLegacyCount += 1;
        break;
    }
  }
  const eligibleLookups = hits + misses;
  return {
    eligibleLookups,
    hits,
    misses,
    hitRate: eligibleLookups > 0 ? hits / eligibleLookups : null,
    bypassedCount,
    unavailableCount,
    unknownLegacyCount,
    providerCallsAvoided: hits,
  };
}

export function classifyTerminalOutcome(ev: {
  gatewayStatus: TraceEventV2["gatewayStatus"];
  usedFallback: boolean;
}): "delivered_direct" | "recovered_fallback" | "failed_interrupted" {
  if (ev.gatewayStatus !== "delivered") {
    return "failed_interrupted";
  }
  // A successful schema repair alone is NOT fallback.
  return ev.usedFallback ? "recovered_fallback" : "delivered_direct";
}

export function matchesOutcomeFilter(
  ev: {
    gatewayStatus: TraceEventV2["gatewayStatus"];
    usedFallback: boolean;
    policyDecision?: TraceEventV2["policyDecision"];
    errorCode?: string | null;
    schemaValidationStatus?: TraceEventV2["schemaValidationStatus"];
  },
  filter: ActivityOutcomeFilter,
): boolean {
  if (filter === "all") return true;
  const cat = classifyTerminalOutcome(ev);
  if (filter === "delivered_direct") return cat === "delivered_direct";
  if (filter === "recovered_fallback") return cat === "recovered_fallback";
  if (filter === "failed_interrupted") return cat === "failed_interrupted";
  if (filter === "blocked_topic") {
    return (
      ev.policyDecision === "blocked_topic" ||
      ev.errorCode === "blocked_topic_policy"
    );
  }
  if (filter === "schema_repaired") {
    return ev.schemaValidationStatus === "invalid_repaired";
  }
  return ev.schemaValidationStatus === "invalid_failed";
}

export function matchesProviderFilter(
  ev: {
    finalProvider: ProviderId | null;
    attempts: readonly { provider: ProviderId }[];
  },
  provider: ProviderId | "all",
  mode: "final" | "attempted",
): boolean {
  if (provider === "all") return true;
  if (mode === "attempted") {
    return ev.attempts.some((a) => a.provider === provider);
  }
  return ev.finalProvider === provider;
}

function buildOverviewFromRecords(params: {
  options: OverviewQueryOptions;
  events: readonly TraceEventV2[];
  ledgerByTeam: ReadonlyMap<string, LedgerTeamSnapshot>;
}): OverviewResponse {
  const { options, events, ledgerByTeam } = params;
  const fromMs = Date.parse(options.fromIso);
  const toMs = Date.parse(options.toIso);
  const spanMs = Math.max(1, toMs - fromMs);
  const bucketCount = Math.min(Math.max(options.bucketCount ?? 12, 4), 24);
  const bucketSizeMs = spanMs / bucketCount;
  const unobservedRanges = options.unobservedRanges ?? [];

  const isBucketUnobserved = (bStart: number, bEnd: number): boolean =>
    unobservedRanges.some((range) => {
      const rStart = Date.parse(range.fromIso);
      const rEnd = Date.parse(range.toIso);
      return Number.isFinite(rStart) && Number.isFinite(rEnd) && bStart < rEnd && bEnd > rStart;
    });

  const buckets: OverviewBucket[] = [];
  for (let i = 0; i < bucketCount; i += 1) {
    const bStart = fromMs + Math.round(i * bucketSizeMs);
    const bEnd = i === bucketCount - 1 ? toMs : fromMs + Math.round((i + 1) * bucketSizeMs);
    const startIso = new Date(bStart).toISOString();
    buckets.push({
      startIso,
      endIso: new Date(bEnd).toISOString(),
      labelIst: formatIstBucketLabel(startIso, spanMs),
      observed: !isBucketUnobserved(bStart, bEnd),
      deliveredDirect: 0,
      recoveredFallback: 0,
      failedInterrupted: 0,
      blockedTopic: 0,
      schemaRepaired: 0,
    });
  }

  const teamEvents = new Map<string, TraceEventV2[]>();
  for (const t of options.teams) {
    teamEvents.set(t.id, []);
  }

  const allDurations: number[] = [];
  let deliveredDirect = 0;
  let recoveredFallback = 0;
  let failedInterrupted = 0;
  let blockedCount = 0;
  let repairedCount = 0;

  const inWindowEvents: TraceEventV2[] = [];
  for (const ev of events) {
    const list = teamEvents.get(ev.teamId);
    if (!list) continue;
    const ts = Date.parse(ev.startedAtIso);
    if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) continue;

    list.push(ev);
    inWindowEvents.push(ev);
    allDurations.push(ev.totalDurationMs);

    const cat = classifyTerminalOutcome(ev);
    const idx = Math.min(
      bucketCount - 1,
      Math.max(0, Math.floor((ts - fromMs) / bucketSizeMs)),
    );
    const bucket = buckets[idx];

    if (cat === "delivered_direct") {
      deliveredDirect += 1;
      if (bucket) bucket.deliveredDirect += 1;
    } else if (cat === "recovered_fallback") {
      recoveredFallback += 1;
      if (bucket) bucket.recoveredFallback += 1;
    } else {
      failedInterrupted += 1;
      if (bucket) bucket.failedInterrupted += 1;
    }

    if (
      ev.policyDecision === "blocked_topic" ||
      ev.errorCode === "blocked_topic_policy"
    ) {
      blockedCount += 1;
      if (bucket) bucket.blockedTopic += 1;
    }
    if (ev.schemaValidationStatus === "invalid_repaired") {
      repairedCount += 1;
      if (bucket) bucket.schemaRepaired += 1;
    }
  }

  let totalSettledMicroInr = 0;
  let totalPendingHoldCount = 0;
  let totalUnpricedAttemptCount = 0;

  const teamRows: TeamOverviewRow[] = options.teams.map((t) => {
    const evs = teamEvents.get(t.id) ?? [];
    const durations = evs.map((e) => e.totalDurationMs);
    let err = 0;
    let blk = 0;
    let rec = 0;
    let rep = 0;
    for (const e of evs) {
      const cat = classifyTerminalOutcome(e);
      if (cat === "failed_interrupted") err += 1;
      if (cat === "recovered_fallback") rec += 1;
      if (
        e.policyDecision === "blocked_topic" ||
        e.errorCode === "blocked_topic_policy"
      ) {
        blk += 1;
      }
      if (e.schemaValidationStatus === "invalid_repaired") rep += 1;
    }
    // Authoritative ledger figures — NEVER computed from trace rows!
    const ledger = ledgerByTeam.get(t.id);
    const settledMicroInr = ledger?.settledMicroInr ?? 0;
    const pendingHoldCount = ledger?.pendingHoldCount ?? 0;
    const unpricedAttemptCount = ledger?.unpricedAttemptCount ?? 0;
    totalSettledMicroInr += settledMicroInr;
    totalPendingHoldCount += pendingHoldCount;
    totalUnpricedAttemptCount += unpricedAttemptCount;

    return {
      teamId: t.id,
      teamSlug: t.slug,
      teamName: t.name,
      environment: t.environment,
      requestCount: evs.length,
      errorCount: err,
      blockedCount: blk,
      recoveredCount: rec,
      repairedCount: rep,
      p50Ms: computeNearestRankPercentile(durations, 50),
      p95Ms: computeNearestRankPercentile(durations, 95),
      settledMicroInr,
      pendingHoldCount,
      unpricedAttemptCount,
      canOpenTraces: options.canOpenTracesForTeam(t.id),
    };
  });

  // Default sort: settled spend descending, then request count, then name.
  teamRows.sort(
    (a, b) =>
      b.settledMicroInr - a.settledMicroInr ||
      b.requestCount - a.requestCount ||
      a.teamName.localeCompare(b.teamName),
  );

  const droppedEventCount = options.droppedEventCount ?? 0;
  const hasUnobservedBucket = buckets.some((b) => !b.observed);
  const hasCoverageGap = hasUnobservedBucket || droppedEventCount > 0;
  const coverageParts: string[] = [];
  if (hasUnobservedBucket) {
    const gapCount = buckets.filter((b) => !b.observed).length;
    coverageParts.push(
      `${gapCount} unobserved time ${gapCount === 1 ? "bucket" : "buckets"} excluded from trend continuity`,
    );
  }
  if (droppedEventCount > 0) {
    coverageParts.push(
      `${droppedEventCount} trace ${droppedEventCount === 1 ? "event" : "events"} dropped before ingestion (ledger spend remains authoritative)`,
    );
  }

  return {
    scopeLabel: options.scopeLabel,
    selectedTeamSlug: options.selectedTeamSlug,
    environmentLabel: options.environmentLabel,
    isSimulated: options.isSimulated,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
    intervalLabelIst: formatIstIntervalLabel(options.fromIso, options.toIso),
    accountingBasisNote:
      options.accountingBasisNote ??
      "Spend sums authoritative ledger attempts recorded in this UTC interval; trace lag or dropped events do not change billing.",
    hasCoverageGap,
    coverageNote: coverageParts.length > 0 ? coverageParts.join(" · ") : null,
    droppedEventCount,
    totalRequests: deliveredDirect + recoveredFallback + failedInterrupted,
    deliveredDirect,
    recoveredFallback,
    failedInterrupted,
    blockedCount,
    repairedCount,
    p50Ms: computeNearestRankPercentile(allDurations, 50),
    p95Ms: computeNearestRankPercentile(allDurations, 95),
    settledMicroInr: totalSettledMicroInr,
    pendingHoldCount: totalPendingHoldCount,
    unpricedAttemptCount: totalUnpricedAttemptCount,
    cacheStats: computeCacheMetrics(inWindowEvents),
    buckets,
    teams: teamRows,
    lastUpdatedIso: new Date().toISOString(),
  };
}

export function createMemoryOverviewStore(
  getData: () => MemoryOverviewInput,
): OverviewStore {
  return {
    getOverview(options) {
      const data = getData();
      const fromMs = Date.parse(options.fromIso);
      const toMs = Date.parse(options.toIso);
      const allowedIds = new Set(options.teams.map((t) => t.id));
      const ledgerByTeam = new Map<string, LedgerTeamSnapshot>();

      for (const t of options.teams) {
        ledgerByTeam.set(t.id, {
          teamId: t.id,
          settledMicroInr: 0,
          pendingHoldCount: 0,
          unpricedAttemptCount: 0,
        });
      }

      for (const u of data.ledgerUsage ?? []) {
        if (!allowedIds.has(u.teamId)) continue;
        const ts = Date.parse(u.occurredAtIso);
        if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) continue;
        const snap = ledgerByTeam.get(u.teamId);
        if (!snap) continue;
        if (u.status === "settled" && u.costMicroInr !== null) {
          snap.settledMicroInr += u.costMicroInr;
        } else if (u.status === "unpriced") {
          snap.unpricedAttemptCount += 1;
        }
      }

      for (const h of data.pendingHolds ?? []) {
        if (!allowedIds.has(h.teamId)) continue;
        const ts = Date.parse(h.createdAtIso);
        if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) continue;
        const snap = ledgerByTeam.get(h.teamId);
        if (snap) snap.pendingHoldCount += 1;
      }

      return Promise.resolve(
        buildOverviewFromRecords({
          options: {
            ...options,
            droppedEventCount:
              options.droppedEventCount ?? data.droppedEventCount ?? 0,
            unobservedRanges:
              options.unobservedRanges ?? data.unobservedRanges ?? [],
          },
          events: data.events,
          ledgerByTeam,
        }),
      );
    },
  };
}

/**
 * Production PostgreSQL OverviewStore.
 * Queries trace_requests and usage_attempts/budget_reservations SEPARATELY so there
 * is ZERO join multiplication and trace ingestion drops never alter ledger totals.
 */
export function createPostgresOverviewStore(pool: Pool): OverviewStore {
  return {
    async getOverview(options) {
      const teamIds = options.teams.map((t) => t.id);
      if (teamIds.length === 0) {
        return buildOverviewFromRecords({
          options,
          events: [],
          ledgerByTeam: new Map(),
        });
      }

      const traceRes = await pool.query<{
        team_id: string;
        request_id: string;
        event_id: string;
        route: string;
        environment: TraceEventV2["environment"];
        requested_model: string;
        routing_policy: string;
        routing_reason: string | null;
        started_at: Date;
        finished_at: Date;
        total_duration_ms: number;
        gateway_status: TraceEventV2["gatewayStatus"];
        finish_reason: string | null;
        error_code: string | null;
        streamed: boolean;
        used_fallback: boolean;
        final_provider: ProviderId | null;
        cache_decision: TraceEventV2["cacheDecision"];
        cache_eligible: boolean;
        policy_decision: TraceEventV2["policyDecision"] | null;
        schema_validation_status: TraceEventV2["schemaValidationStatus"] | null;
      }>(
        `SELECT team_id, request_id, event_id, route, environment,
                requested_model, routing_policy, routing_reason,
                started_at, finished_at, total_duration_ms,
                gateway_status, finish_reason, error_code, streamed,
                used_fallback, final_provider, cache_decision, cache_eligible,
                policy_decision, schema_validation_status
         FROM trace_requests
         WHERE team_id = ANY($1::text[])
           AND started_at >= $2::timestamptz
           AND started_at < $3::timestamptz
         ORDER BY started_at ASC`,
        [teamIds, options.fromIso, options.toIso],
      );

      const events: TraceEventV2[] = traceRes.rows.map((r) => ({
        schemaVersion: 2,
        eventId: r.event_id,
        requestId: r.request_id,
        teamId: r.team_id,
        teamSlug: "",
        route: r.route,
        environment: r.environment,
        requestedModel: r.requested_model,
        routingPolicy: r.routing_policy,
        routingReason: r.routing_reason,
        startedAtIso: r.started_at.toISOString(),
        finishedAtIso: r.finished_at.toISOString(),
        totalDurationMs: r.total_duration_ms,
        gatewayStatus: r.gateway_status,
        finishReason: r.finish_reason,
        errorCode: r.error_code,
        streamed: r.streamed,
        usedFallback: r.used_fallback,
        finalProvider: r.final_provider,
        cacheDecision: r.cache_decision,
        cacheEligible: r.cache_eligible,
        redactionCounts: {},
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
      }));

      // Independent ledger aggregation (no join to trace_requests!).
      const usageRes = await pool.query<{
        team_id: string;
        settled_micro_inr: string;
        unpriced_count: string;
      }>(
        `SELECT team_id,
                COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(cost_micro_inr, 0) ELSE 0 END), 0)::text AS settled_micro_inr,
                COUNT(*) FILTER (WHERE status = 'unpriced')::text AS unpriced_count
         FROM usage_attempts
         WHERE team_id = ANY($1::text[])
           AND COALESCE(reconciled_at, created_at) >= $2::timestamptz
           AND COALESCE(reconciled_at, created_at) < $3::timestamptz
         GROUP BY team_id`,
        [teamIds, options.fromIso, options.toIso],
      );

      const holdRes = await pool.query<{
        team_id: string;
        hold_count: string;
      }>(
        `SELECT team_id, COUNT(*)::text AS hold_count
         FROM budget_reservations
         WHERE team_id = ANY($1::text[])
           AND status IN ('open', 'pending_hold')
           AND created_at >= $2::timestamptz
           AND created_at < $3::timestamptz
         GROUP BY team_id`,
        [teamIds, options.fromIso, options.toIso],
      );

      const ledgerByTeam = new Map<string, LedgerTeamSnapshot>();
      for (const id of teamIds) {
        ledgerByTeam.set(id, {
          teamId: id,
          settledMicroInr: 0,
          pendingHoldCount: 0,
          unpricedAttemptCount: 0,
        });
      }
      for (const u of usageRes.rows) {
        const snap = ledgerByTeam.get(u.team_id);
        if (snap) {
          snap.settledMicroInr = Number(u.settled_micro_inr);
          snap.unpricedAttemptCount = Number(u.unpriced_count);
        }
      }
      for (const h of holdRes.rows) {
        const snap = ledgerByTeam.get(h.team_id);
        if (snap) {
          snap.pendingHoldCount = Number(h.hold_count);
        }
      }

      return buildOverviewFromRecords({ options, events, ledgerByTeam });
    },
  };
}
