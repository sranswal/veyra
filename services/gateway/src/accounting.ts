import { randomUUID } from "node:crypto";
import type { AttemptKind, CostStatus, ProviderId } from "@veyra/contracts";
import type { Pool } from "pg";
import type { Clock } from "./clock.js";

export interface PriceRevision {
  id: string;
  provider: ProviderId;
  model: string;
  /** Integer micro-INR per 1,000 prompt tokens (1 INR = 1,000,000 micro-INR). */
  promptMicroInrPer1k: number;
  /** Integer micro-INR per 1,000 completion tokens. */
  completionMicroInrPer1k: number;
  fxRevision: string;
}

export interface PeriodInfo {
  periodKey: string;
  resetAtIso: string;
}

/**
 * UTC calendar month period boundary (e.g. "2026-12", reset at "2027-01-01T00:00:00.000Z").
 */
export function getUtcPeriodInfo(nowMs: number): PeriodInfo {
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const periodKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  const resetAtMs = Date.UTC(year, month + 1, 1, 0, 0, 0, 0);
  return {
    periodKey,
    resetAtIso: new Date(resetAtMs).toISOString(),
  };
}

/**
 * Integer micro-INR cost calculation with explicit ceiling rounding (no float totals).
 */
export function computeCostMicroInr(params: {
  promptTokens: number;
  completionTokens: number;
  price: PriceRevision;
}): number {
  const p = BigInt(Math.max(0, Math.round(params.promptTokens)));
  const c = BigInt(Math.max(0, Math.round(params.completionTokens)));
  const pRate = BigInt(Math.max(0, Math.round(params.price.promptMicroInrPer1k)));
  const cRate = BigInt(
    Math.max(0, Math.round(params.price.completionMicroInrPer1k)),
  );
  const numerator = p * pRate + c * cRate;
  if (numerator === 0n) return 0;
  // Ceiling integer division by 1000 so fractional micro-INR never rounds down to zero.
  const rounded = (numerator + 999n) / 1000n;
  return Number(rounded);
}

/**
 * Converts INR decimal input into exact integer micro-INR using rounded integer math.
 */
export function inrToMicroInr(inr: number): number {
  if (!Number.isFinite(inr) || inr < 0) {
    throw new Error("INR amount must be a non-negative finite number.");
  }
  return Math.round(inr * 1_000_000);
}

/**
 * Conservative pre-dispatch token ceiling estimate including message framing and tools.
 */
export function estimateConservativeTokens(params: {
  messages: readonly unknown[];
  tools?: readonly unknown[] | undefined;
  maxCompletionTokens: number;
}): { estimatedPromptTokens: number; maxCompletionTokens: number; totalCeiling: number } {
  const msgBytes = Buffer.byteLength(JSON.stringify(params.messages), "utf8");
  const toolsBytes = params.tools
    ? Buffer.byteLength(JSON.stringify(params.tools), "utf8")
    : 0;
  // Conservative ~3 bytes/token + fixed framing overhead per message.
  const framingOverhead = params.messages.length * 8 + (params.tools ? 32 : 0);
  const estimatedPromptTokens = Math.ceil((msgBytes + toolsBytes) / 3) + framingOverhead;
  const maxCompletionTokens = Math.max(1, Math.round(params.maxCompletionTokens));
  return {
    estimatedPromptTokens,
    maxCompletionTokens,
    totalCeiling: estimatedPromptTokens + maxCompletionTokens,
  };
}

export interface ReservationHandle {
  id: string;
  teamId: string;
  requestId: string;
  attemptId?: string | undefined;
  attemptKind: AttemptKind;
  priceRevisionId?: string | null | undefined;
  fxRevision?: string | null | undefined;
  periodKey: string;
  resetAtIso: string;
  reservedTokens: number;
  reservedMicroInr: number;
}

export type ReserveResult =
  | { allowed: true; reservation: ReservationHandle }
  | {
      allowed: false;
      code: "token_budget_exceeded" | "inr_budget_exceeded";
      message: string;
      resetAtIso: string;
      retryAfterSeconds: number;
    };

export interface SettleAttemptInput {
  attemptId: string;
  attemptKind?: AttemptKind | undefined;
  reservationId: string;
  teamId: string;
  requestId: string;
  periodKey: string;
  provider: ProviderId;
  model: string;
  price: PriceRevision | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  billable: boolean;
  uncertainOrMissingUsage: boolean;
}

export interface ReconcilePendingInput {
  attemptId: string;
  resolution: "late_usage" | "confirmed_zero";
  promptTokens?: number | null | undefined;
  completionTokens?: number | null | undefined;
  totalTokens?: number | null | undefined;
  note?: string | undefined;
}

export interface ReconcilePendingResult {
  found: boolean;
  duplicate: boolean;
  status: "settled" | "unpriced" | "not_billable" | "not_pending";
  periodKey: string | null;
  costMicroInr: number | null;
  costStatus: CostStatus | null;
  overageFlagged: boolean;
}

export interface PendingHoldInfo {
  reservationId: string;
  attemptId: string | null;
  attemptKind: AttemptKind;
  teamId: string;
  requestId: string;
  periodKey: string;
  reservedTokens: number;
  reservedMicroInr: number;
  status: "open" | "pending_hold";
  createdAtIso: string;
}

export interface SettleAttemptResult {
  duplicate: boolean;
  status: "settled" | "pending" | "unpriced" | "not_billable";
  costMicroInr: number | null;
  costStatus: CostStatus;
  overageFlagged: boolean;
}

export interface TeamLedgerSummary {
  teamId: string;
  periodKey: string;
  resetAtIso: string;
  tokenLimit: number | null;
  microInrLimit: number | null;
  reservedTokens: number;
  spentTokens: number;
  reservedMicroInr: number;
  spentMicroInr: number;
  pendingHoldCount: number;
  overageCount: number;
}

export interface LedgerAttemptRecord {
  teamId: string;
  attemptId: string;
  requestId: string;
  periodKey: string;
  occurredAtIso: string;
  status: "settled" | "pending" | "unpriced" | "not_billable";
  costMicroInr: number | null;
}

export interface BudgetLedger {
  getPriceRevision(
    provider: ProviderId,
    model: string,
  ): Promise<PriceRevision | null>;
  reserve(input: {
    teamId: string;
    requestId: string;
    attemptId?: string | undefined;
    attemptKind?: AttemptKind | undefined;
    priceRevisionId?: string | null | undefined;
    fxRevision?: string | null | undefined;
    tokenLimit: number | null;
    microInrLimit: number | null;
    estimatedTokens: number;
    estimatedMicroInr: number;
  }): Promise<ReserveResult>;
  settleAttempt(input: SettleAttemptInput): Promise<SettleAttemptResult>;
  finalizeReservation(reservationId: string): Promise<void>;
  reconcilePendingAttempt(
    input: ReconcilePendingInput,
  ): Promise<ReconcilePendingResult>;
  listPendingHolds(teamId?: string): Promise<PendingHoldInfo[]>;
  listAttemptRecords?(): Promise<LedgerAttemptRecord[]>;
  getSummary(teamId: string, periodKey?: string): Promise<TeamLedgerSummary>;
}

/**
 * Deterministic in-memory BudgetLedger mirroring the PostgreSQL transaction invariants.
 */
export function createMemoryBudgetLedger(
  clock: Clock,
  prices: readonly PriceRevision[] = [],
): BudgetLedger {
  const priceMap = new Map<string, PriceRevision>();
  for (const p of prices) {
    priceMap.set(`${p.provider}:${p.model}`, p);
  }

  interface PeriodState {
    teamId: string;
    periodKey: string;
    resetAtIso: string;
    tokenLimit: number | null;
    microInrLimit: number | null;
    reservedTokens: number;
    spentTokens: number;
    reservedMicroInr: number;
    spentMicroInr: number;
  }

  interface ReservationState extends ReservationHandle {
    settledTokens: number;
    settledMicroInr: number;
    hasPendingHold: boolean;
    status: "open" | "settled" | "released" | "pending_hold";
    createdAtIso: string;
  }

  interface AttemptRow extends SettleAttemptResult {
    attemptId: string;
    attemptKind: AttemptKind;
    reservationId: string;
    teamId: string;
    requestId: string;
    periodKey: string;
    occurredAtIso: string;
    priceSnapshot: PriceRevision | null;
    reconciledAtIso: string | null;
    reconciliationNote: string | null;
  }

  const priceById = new Map<string, PriceRevision>();
  for (const p of prices) {
    priceById.set(p.id, p);
  }
  const periods = new Map<string, PeriodState>();
  const reservations = new Map<string, ReservationState>();
  const attempts = new Map<string, AttemptRow>();

  const getOrCreatePeriod = (
    teamId: string,
    periodKey: string,
    resetAtIso: string,
    tokenLimit: number | null,
    microInrLimit: number | null,
  ): PeriodState => {
    const k = `${teamId}:${periodKey}`;
    let p = periods.get(k);
    if (!p) {
      p = {
        teamId,
        periodKey,
        resetAtIso,
        tokenLimit,
        microInrLimit,
        reservedTokens: 0,
        spentTokens: 0,
        reservedMicroInr: 0,
        spentMicroInr: 0,
      };
      periods.set(k, p);
    } else {
      if (tokenLimit !== null) p.tokenLimit = tokenLimit;
      if (microInrLimit !== null) p.microInrLimit = microInrLimit;
    }
    return p;
  };

  return {
    getPriceRevision(provider, model) {
      return Promise.resolve(priceMap.get(`${provider}:${model}`) ?? null);
    },

    reserve(input) {
      const now = clock.now();
      const { periodKey, resetAtIso } = getUtcPeriodInfo(now);
      const p = getOrCreatePeriod(
        input.teamId,
        periodKey,
        resetAtIso,
        input.tokenLimit,
        input.microInrLimit,
      );

      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((Date.parse(p.resetAtIso) - now) / 1000),
      );

      if (input.tokenLimit !== null) {
        if (
          input.tokenLimit === 0 ||
          p.spentTokens + p.reservedTokens + input.estimatedTokens >
            input.tokenLimit
        ) {
          return Promise.resolve({
            allowed: false,
            code: "token_budget_exceeded",
            message: `Team token budget exhausted for period ${periodKey}.`,
            resetAtIso: p.resetAtIso,
            retryAfterSeconds,
          });
        }
      }

      if (input.microInrLimit !== null) {
        if (
          input.microInrLimit === 0 ||
          p.spentMicroInr + p.reservedMicroInr + input.estimatedMicroInr >
            input.microInrLimit
        ) {
          return Promise.resolve({
            allowed: false,
            code: "inr_budget_exceeded",
            message: `Team INR budget exhausted for period ${periodKey}.`,
            resetAtIso: p.resetAtIso,
            retryAfterSeconds,
          });
        }
      }

      const id = `res_${randomUUID()}`;
      const attemptKind: AttemptKind = input.attemptKind ?? "primary";
      const resv: ReservationState = {
        id,
        teamId: input.teamId,
        requestId: input.requestId,
        attemptId: input.attemptId,
        attemptKind,
        priceRevisionId: input.priceRevisionId ?? null,
        fxRevision: input.fxRevision ?? null,
        periodKey,
        resetAtIso: p.resetAtIso,
        reservedTokens: input.estimatedTokens,
        reservedMicroInr: input.estimatedMicroInr,
        settledTokens: 0,
        settledMicroInr: 0,
        hasPendingHold: false,
        status: "open",
        createdAtIso: new Date(now).toISOString(),
      };
      p.reservedTokens += input.estimatedTokens;
      p.reservedMicroInr += input.estimatedMicroInr;
      reservations.set(id, resv);

      return Promise.resolve({
        allowed: true,
        reservation: {
          id: resv.id,
          teamId: resv.teamId,
          requestId: resv.requestId,
          attemptId: resv.attemptId,
          attemptKind: resv.attemptKind,
          priceRevisionId: resv.priceRevisionId,
          fxRevision: resv.fxRevision,
          periodKey: resv.periodKey,
          resetAtIso: resv.resetAtIso,
          reservedTokens: resv.reservedTokens,
          reservedMicroInr: resv.reservedMicroInr,
        },
      });
    },

    settleAttempt(input) {
      const existing = attempts.get(input.attemptId);
      if (existing) {
        return Promise.resolve({
          duplicate: true,
          status: existing.status,
          costMicroInr: existing.costMicroInr,
          costStatus: existing.costStatus,
          overageFlagged: existing.overageFlagged,
        });
      }

      const resv = reservations.get(input.reservationId);
      const periodKey = resv?.periodKey ?? input.periodKey;
      const p = periods.get(`${input.teamId}:${periodKey}`);

      if (input.price) {
        priceById.set(input.price.id, input.price);
      }

      if (!input.billable) {
        const row: AttemptRow = {
          attemptId: input.attemptId,
          attemptKind: input.attemptKind ?? resv?.attemptKind ?? "primary",
          reservationId: input.reservationId,
          teamId: input.teamId,
          requestId: input.requestId,
          periodKey,
          occurredAtIso: new Date(clock.now()).toISOString(),
          priceSnapshot: input.price,
          reconciledAtIso: null,
          reconciliationNote: null,
          duplicate: false,
          status: "not_billable",
          costMicroInr: 0,
          costStatus: "confirmed_zero",
          overageFlagged: false,
        };
        attempts.set(input.attemptId, row);
        return Promise.resolve(row);
      }

      if (
        input.uncertainOrMissingUsage ||
        input.promptTokens === null ||
        input.completionTokens === null
      ) {
        if (resv) {
          resv.hasPendingHold = true;
          resv.status = "pending_hold";
        }
        const row: AttemptRow = {
          attemptId: input.attemptId,
          attemptKind: input.attemptKind ?? resv?.attemptKind ?? "primary",
          reservationId: input.reservationId,
          teamId: input.teamId,
          requestId: input.requestId,
          periodKey,
          occurredAtIso: new Date(clock.now()).toISOString(),
          priceSnapshot: input.price,
          reconciledAtIso: null,
          reconciliationNote: null,
          duplicate: false,
          status: "pending",
          costMicroInr: null,
          costStatus: "pending",
          overageFlagged: false,
        };
        attempts.set(input.attemptId, row);
        return Promise.resolve(row);
      }

      const totalTokens =
        input.totalTokens ?? input.promptTokens + input.completionTokens;

      if (!input.price) {
        if (p) {
          p.spentTokens += totalTokens;
        }
        if (resv) {
          resv.settledTokens += totalTokens;
        }
        const row: AttemptRow = {
          attemptId: input.attemptId,
          attemptKind: input.attemptKind ?? resv?.attemptKind ?? "primary",
          reservationId: input.reservationId,
          teamId: input.teamId,
          requestId: input.requestId,
          periodKey,
          occurredAtIso: new Date(clock.now()).toISOString(),
          priceSnapshot: null,
          reconciledAtIso: null,
          reconciliationNote: null,
          duplicate: false,
          status: "unpriced",
          costMicroInr: null,
          costStatus: "unpriced",
          overageFlagged: resv ? resv.settledTokens > resv.reservedTokens : false,
        };
        attempts.set(input.attemptId, row);
        return Promise.resolve(row);
      }

      const costMicroInr = computeCostMicroInr({
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        price: input.price,
      });

      if (p) {
        p.spentTokens += totalTokens;
        p.spentMicroInr += costMicroInr;
      }
      let overageFlagged = false;
      if (resv) {
        resv.settledTokens += totalTokens;
        resv.settledMicroInr += costMicroInr;
        overageFlagged =
          resv.settledTokens > resv.reservedTokens ||
          resv.settledMicroInr > resv.reservedMicroInr;
      }

      const row: AttemptRow = {
        attemptId: input.attemptId,
        attemptKind: input.attemptKind ?? resv?.attemptKind ?? "primary",
        reservationId: input.reservationId,
        teamId: input.teamId,
        requestId: input.requestId,
        periodKey,
        occurredAtIso: new Date(clock.now()).toISOString(),
        priceSnapshot: input.price,
        reconciledAtIso: null,
        reconciliationNote: null,
        duplicate: false,
        status: "settled",
        costMicroInr,
        costStatus: costMicroInr === 0 ? "confirmed_zero" : "settled",
        overageFlagged,
      };
      attempts.set(input.attemptId, row);
      return Promise.resolve(row);
    },

    finalizeReservation(reservationId) {
      const resv = reservations.get(reservationId);
      if (!resv || resv.status === "settled" || resv.status === "released") {
        return Promise.resolve();
      }
      if (resv.hasPendingHold) {
        // Keep durable hold on uncertain disconnects / missing usage.
        resv.status = "pending_hold";
        return Promise.resolve();
      }
      const p = periods.get(`${resv.teamId}:${resv.periodKey}`);
      if (p) {
        p.reservedTokens = Math.max(0, p.reservedTokens - resv.reservedTokens);
        p.reservedMicroInr = Math.max(
          0,
          p.reservedMicroInr - resv.reservedMicroInr,
        );
      }
      resv.status =
        resv.settledTokens > 0 || resv.settledMicroInr > 0
          ? "settled"
          : "released";
      return Promise.resolve();
    },

    reconcilePendingAttempt(input) {
      const row = attempts.get(input.attemptId);
      if (!row) {
        // 04A Phase 1 fix: recover open/pending budget_reservations hold even when
        // settlement failed BEFORE a usage_attempts row was persisted!
        let orphanResv: ReservationState | undefined;
        for (const r of reservations.values()) {
          if (r.attemptId === input.attemptId) {
            orphanResv = r;
            break;
          }
        }
        if (!orphanResv) {
          return Promise.resolve({
            found: false,
            duplicate: false,
            status: "not_pending",
            periodKey: null,
            costMicroInr: null,
            costStatus: null,
            overageFlagged: false,
          });
        }
        if (orphanResv.status === "settled" || orphanResv.status === "released") {
          return Promise.resolve({
            found: true,
            duplicate: true,
            status: orphanResv.status === "released" ? "not_billable" : "settled",
            periodKey: orphanResv.periodKey,
            costMicroInr: orphanResv.settledMicroInr,
            costStatus:
              orphanResv.settledMicroInr === 0 ? "confirmed_zero" : "settled",
            overageFlagged:
              orphanResv.settledTokens > orphanResv.reservedTokens ||
              orphanResv.settledMicroInr > orphanResv.reservedMicroInr,
          });
        }

        const p = periods.get(`${orphanResv.teamId}:${orphanResv.periodKey}`);
        const nowIso = new Date(clock.now()).toISOString();
        if (input.resolution === "confirmed_zero") {
          if (p) {
            p.reservedTokens = Math.max(0, p.reservedTokens - orphanResv.reservedTokens);
            p.reservedMicroInr = Math.max(
              0,
              p.reservedMicroInr - orphanResv.reservedMicroInr,
            );
          }
          orphanResv.hasPendingHold = false;
          orphanResv.status = "released";
          const recRow: AttemptRow = {
            attemptId: input.attemptId,
            attemptKind: orphanResv.attemptKind,
            reservationId: orphanResv.id,
            teamId: orphanResv.teamId,
            requestId: orphanResv.requestId,
            periodKey: orphanResv.periodKey,
            occurredAtIso: nowIso,
            priceSnapshot: orphanResv.priceRevisionId
              ? priceById.get(orphanResv.priceRevisionId) ?? null
              : null,
            reconciledAtIso: nowIso,
            reconciliationNote:
              input.note ?? "recovered_open_hold_confirmed_zero",
            duplicate: false,
            status: "not_billable",
            costMicroInr: 0,
            costStatus: "confirmed_zero",
            overageFlagged: false,
          };
          attempts.set(input.attemptId, recRow);
          return Promise.resolve({
            found: true,
            duplicate: false,
            status: "not_billable",
            periodKey: orphanResv.periodKey,
            costMicroInr: 0,
            costStatus: "confirmed_zero",
            overageFlagged: false,
          });
        }

        const promptTokens = input.promptTokens ?? null;
        const completionTokens = input.completionTokens ?? null;
        if (promptTokens === null || completionTokens === null) {
          return Promise.reject(
            new Error(
              "late_usage reconciliation requires non-null promptTokens and completionTokens.",
            ),
          );
        }
        const totalTokens = input.totalTokens ?? promptTokens + completionTokens;
        const pinnedPrice = orphanResv.priceRevisionId
          ? priceById.get(orphanResv.priceRevisionId) ?? null
          : null;
        const costMicroInr = pinnedPrice
          ? computeCostMicroInr({ promptTokens, completionTokens, price: pinnedPrice })
          : null;
        const nextStatus: "settled" | "unpriced" = pinnedPrice
          ? "settled"
          : "unpriced";
        const overage =
          totalTokens > orphanResv.reservedTokens ||
          (costMicroInr !== null && costMicroInr > orphanResv.reservedMicroInr);

        if (p) {
          p.spentTokens += totalTokens;
          p.spentMicroInr += costMicroInr ?? 0;
          p.reservedTokens = Math.max(0, p.reservedTokens - orphanResv.reservedTokens);
          p.reservedMicroInr = Math.max(
            0,
            p.reservedMicroInr - orphanResv.reservedMicroInr,
          );
        }
        orphanResv.settledTokens = totalTokens;
        orphanResv.settledMicroInr = costMicroInr ?? 0;
        orphanResv.hasPendingHold = false;
        orphanResv.status = "settled";

        const recRow: AttemptRow = {
          attemptId: input.attemptId,
          attemptKind: orphanResv.attemptKind,
          reservationId: orphanResv.id,
          teamId: orphanResv.teamId,
          requestId: orphanResv.requestId,
          periodKey: orphanResv.periodKey,
          occurredAtIso: nowIso,
          priceSnapshot: pinnedPrice,
          reconciledAtIso: nowIso,
          reconciliationNote: input.note ?? "recovered_open_hold_late_usage",
          duplicate: false,
          status: nextStatus,
          costMicroInr,
          costStatus:
            nextStatus === "unpriced"
              ? "unpriced"
              : costMicroInr === 0
                ? "confirmed_zero"
                : "settled",
          overageFlagged: overage,
        };
        attempts.set(input.attemptId, recRow);
        return Promise.resolve({
          found: true,
          duplicate: false,
          status: nextStatus,
          periodKey: orphanResv.periodKey,
          costMicroInr,
          costStatus: recRow.costStatus,
          overageFlagged: overage,
        });
      }
      if (row.status !== "pending") {
        // Idempotent duplicate reconciliation: return existing settled state without double mutation.
        return Promise.resolve({
          found: true,
          duplicate: true,
          status: row.status,
          periodKey: row.periodKey,
          costMicroInr: row.costMicroInr,
          costStatus: row.costStatus,
          overageFlagged: row.overageFlagged,
        });
      }

      const resv = reservations.get(row.reservationId);
      const periodKey = resv?.periodKey ?? row.periodKey;
      const p = periods.get(`${row.teamId}:${periodKey}`);
      const nowIso = new Date(clock.now()).toISOString();

      if (input.resolution === "confirmed_zero") {
        row.status = "not_billable";
        row.costMicroInr = 0;
        row.costStatus = "confirmed_zero";
        row.reconciledAtIso = nowIso;
        row.reconciliationNote = input.note ?? "confirmed_not_billable";
        if (resv && resv.status === "pending_hold") {
          if (p) {
            p.reservedTokens = Math.max(0, p.reservedTokens - resv.reservedTokens);
            p.reservedMicroInr = Math.max(
              0,
              p.reservedMicroInr - resv.reservedMicroInr,
            );
          }
          resv.hasPendingHold = false;
          resv.status =
            resv.settledTokens > 0 || resv.settledMicroInr > 0
              ? "settled"
              : "released";
        }
        return Promise.resolve({
          found: true,
          duplicate: false,
          status: "not_billable",
          periodKey,
          costMicroInr: 0,
          costStatus: "confirmed_zero",
          overageFlagged: false,
        });
      }

      const promptTokens = input.promptTokens ?? null;
      const completionTokens = input.completionTokens ?? null;
      if (promptTokens === null || completionTokens === null) {
        return Promise.reject(
          new Error(
            "late_usage reconciliation requires non-null promptTokens and completionTokens.",
          ),
        );
      }

      const totalTokens = input.totalTokens ?? promptTokens + completionTokens;
      const pinnedPrice =
        row.priceSnapshot ??
        (resv?.priceRevisionId ? priceById.get(resv.priceRevisionId) ?? null : null);

      if (!pinnedPrice) {
        if (p) {
          p.spentTokens += totalTokens;
          if (resv && resv.status === "pending_hold") {
            p.reservedTokens = Math.max(0, p.reservedTokens - resv.reservedTokens);
            p.reservedMicroInr = Math.max(
              0,
              p.reservedMicroInr - resv.reservedMicroInr,
            );
          }
        }
        const overage = resv
          ? resv.settledTokens + totalTokens > resv.reservedTokens
          : false;
        if (resv) {
          resv.settledTokens += totalTokens;
          resv.hasPendingHold = false;
          resv.status = "settled";
        }
        row.status = "unpriced";
        row.costMicroInr = null;
        row.costStatus = "unpriced";
        row.overageFlagged = overage;
        row.reconciledAtIso = nowIso;
        row.reconciliationNote = input.note ?? "reconciled_late_usage_unpriced";
        return Promise.resolve({
          found: true,
          duplicate: false,
          status: "unpriced",
          periodKey,
          costMicroInr: null,
          costStatus: "unpriced",
          overageFlagged: overage,
        });
      }

      const costMicroInr = computeCostMicroInr({
        promptTokens,
        completionTokens,
        price: pinnedPrice,
      });
      const overage = resv
        ? resv.settledTokens + totalTokens > resv.reservedTokens ||
          resv.settledMicroInr + costMicroInr > resv.reservedMicroInr
        : false;
      if (p) {
        p.spentTokens += totalTokens;
        p.spentMicroInr += costMicroInr;
        if (resv && resv.status === "pending_hold") {
          p.reservedTokens = Math.max(0, p.reservedTokens - resv.reservedTokens);
          p.reservedMicroInr = Math.max(
            0,
            p.reservedMicroInr - resv.reservedMicroInr,
          );
        }
      }
      if (resv) {
        resv.settledTokens += totalTokens;
        resv.settledMicroInr += costMicroInr;
        resv.hasPendingHold = false;
        resv.status = "settled";
      }
      row.status = "settled";
      row.costMicroInr = costMicroInr;
      row.costStatus = costMicroInr === 0 ? "confirmed_zero" : "settled";
      row.overageFlagged = overage;
      row.reconciledAtIso = nowIso;
      row.reconciliationNote = input.note ?? "reconciled_late_usage";
      return Promise.resolve({
        found: true,
        duplicate: false,
        status: "settled",
        periodKey,
        costMicroInr,
        costStatus: row.costStatus,
        overageFlagged: overage,
      });
    },

    listPendingHolds(teamIdFilter) {
      const out: PendingHoldInfo[] = [];
      for (const r of reservations.values()) {
        if (teamIdFilter && r.teamId !== teamIdFilter) continue;
        if (r.status === "open" || r.status === "pending_hold") {
          out.push({
            reservationId: r.id,
            attemptId: r.attemptId ?? null,
            attemptKind: r.attemptKind,
            teamId: r.teamId,
            requestId: r.requestId,
            periodKey: r.periodKey,
            reservedTokens: r.reservedTokens,
            reservedMicroInr: r.reservedMicroInr,
            status: r.status,
            createdAtIso: r.createdAtIso,
          });
        }
      }
      out.sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
      return Promise.resolve(out);
    },

    listAttemptRecords() {
      const out: LedgerAttemptRecord[] = [];
      for (const a of attempts.values()) {
        out.push({
          teamId: a.teamId,
          attemptId: a.attemptId,
          requestId: a.requestId,
          periodKey: a.periodKey,
          occurredAtIso: a.occurredAtIso,
          status: a.status,
          costMicroInr: a.costMicroInr,
        });
      }
      out.sort((a, b) => a.occurredAtIso.localeCompare(b.occurredAtIso));
      return Promise.resolve(out);
    },

    getSummary(teamId, periodKeyOverride) {
      const info = getUtcPeriodInfo(clock.now());
      const periodKey = periodKeyOverride ?? info.periodKey;
      const p = periods.get(`${teamId}:${periodKey}`);
      let pendingHoldCount = 0;
      for (const r of reservations.values()) {
        if (
          r.teamId === teamId &&
          r.periodKey === periodKey &&
          r.status === "pending_hold"
        ) {
          pendingHoldCount += 1;
        }
      }
      let overageCount = 0;
      for (const a of attempts.values()) {
        if (
          a.teamId === teamId &&
          a.periodKey === periodKey &&
          a.overageFlagged
        ) {
          overageCount += 1;
        }
      }
      return Promise.resolve({
        teamId,
        periodKey,
        resetAtIso: p?.resetAtIso ?? info.resetAtIso,
        tokenLimit: p?.tokenLimit ?? null,
        microInrLimit: p?.microInrLimit ?? null,
        reservedTokens: p?.reservedTokens ?? 0,
        spentTokens: p?.spentTokens ?? 0,
        reservedMicroInr: p?.reservedMicroInr ?? 0,
        spentMicroInr: p?.spentMicroInr ?? 0,
        pendingHoldCount,
        overageCount,
      });
    },
  };
}

/**
 * Production PostgreSQL-backed BudgetLedger using SHORT atomic transactions.
 * NEVER held open across external provider network calls.
 */
export function createPostgresBudgetLedger(
  pool: Pool,
  clock: Clock,
): BudgetLedger {
  return {
    async getPriceRevision(provider, model) {
      const res = await pool.query<{
        id: string;
        provider: ProviderId;
        model: string;
        prompt_micro_inr_per_1k: number;
        completion_micro_inr_per_1k: number;
        fx_revision: string;
      }>(
        `SELECT id, provider, model, prompt_micro_inr_per_1k, completion_micro_inr_per_1k, fx_revision
         FROM price_revisions
         WHERE provider = $1 AND model = $2 AND effective_from <= now()
         ORDER BY effective_from DESC
         LIMIT 1`,
        [provider, model],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        provider: row.provider,
        model: row.model,
        promptMicroInrPer1k: row.prompt_micro_inr_per_1k,
        completionMicroInrPer1k: row.completion_micro_inr_per_1k,
        fxRevision: row.fx_revision,
      };
    },

    async reserve(input) {
      const now = clock.now();
      const { periodKey, resetAtIso } = getUtcPeriodInfo(now);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO team_budget_periods (team_id, period_key, reset_at, token_limit, micro_inr_limit)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (team_id, period_key) DO NOTHING`,
          [input.teamId, periodKey, resetAtIso, input.tokenLimit, input.microInrLimit],
        );

        const rowRes = await client.query<{
          spent_tokens: string;
          reserved_tokens: string;
          spent_micro_inr: string;
          reserved_micro_inr: string;
          reset_at: Date;
        }>(
          `SELECT spent_tokens, reserved_tokens, spent_micro_inr, reserved_micro_inr, reset_at
           FROM team_budget_periods
           WHERE team_id = $1 AND period_key = $2
           FOR UPDATE`,
          [input.teamId, periodKey],
        );
        const row = rowRes.rows[0];
        if (!row) {
          throw new Error("Failed to lock team budget period row.");
        }

        const spentTokens = Number(row.spent_tokens);
        const reservedTokens = Number(row.reserved_tokens);
        const spentMicroInr = Number(row.spent_micro_inr);
        const reservedMicroInr = Number(row.reserved_micro_inr);
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((row.reset_at.getTime() - now) / 1000),
        );

        if (
          input.tokenLimit !== null &&
          (input.tokenLimit === 0 ||
            spentTokens + reservedTokens + input.estimatedTokens >
              input.tokenLimit)
        ) {
          await client.query("ROLLBACK");
          return {
            allowed: false,
            code: "token_budget_exceeded",
            message: `Team token budget exhausted for period ${periodKey}.`,
            resetAtIso: row.reset_at.toISOString(),
            retryAfterSeconds,
          };
        }

        if (
          input.microInrLimit !== null &&
          (input.microInrLimit === 0 ||
            spentMicroInr + reservedMicroInr + input.estimatedMicroInr >
              input.microInrLimit)
        ) {
          await client.query("ROLLBACK");
          return {
            allowed: false,
            code: "inr_budget_exceeded",
            message: `Team INR budget exhausted for period ${periodKey}.`,
            resetAtIso: row.reset_at.toISOString(),
            retryAfterSeconds,
          };
        }

        const id = `res_${randomUUID()}`;
        const attemptKind: AttemptKind = input.attemptKind ?? "primary";
        await client.query(
          `UPDATE team_budget_periods
           SET reserved_tokens = reserved_tokens + $3,
               reserved_micro_inr = reserved_micro_inr + $4,
               token_limit = COALESCE($5, token_limit),
               micro_inr_limit = COALESCE($6, micro_inr_limit),
               updated_at = now()
           WHERE team_id = $1 AND period_key = $2`,
          [
            input.teamId,
            periodKey,
            input.estimatedTokens,
            input.estimatedMicroInr,
            input.tokenLimit,
            input.microInrLimit,
          ],
        );

        await client.query(
          `INSERT INTO budget_reservations (
             id, team_id, request_id, attempt_id, attempt_kind,
             price_revision_id, fx_revision, period_key,
             reserved_tokens, reserved_micro_inr, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open')`,
          [
            id,
            input.teamId,
            input.requestId,
            input.attemptId ?? null,
            attemptKind,
            input.priceRevisionId ?? null,
            input.fxRevision ?? null,
            periodKey,
            input.estimatedTokens,
            input.estimatedMicroInr,
          ],
        );

        await client.query("COMMIT");
        return {
          allowed: true,
          reservation: {
            id,
            teamId: input.teamId,
            requestId: input.requestId,
            attemptId: input.attemptId,
            attemptKind,
            priceRevisionId: input.priceRevisionId ?? null,
            fxRevision: input.fxRevision ?? null,
            periodKey,
            resetAtIso: row.reset_at.toISOString(),
            reservedTokens: input.estimatedTokens,
            reservedMicroInr: input.estimatedMicroInr,
          },
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async settleAttempt(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const exists = await client.query<{
          status: SettleAttemptResult["status"];
          cost_micro_inr: string | null;
          overage_flagged: boolean;
        }>(
          `SELECT status, cost_micro_inr, overage_flagged
           FROM usage_attempts WHERE attempt_id = $1`,
          [input.attemptId],
        );
        if (exists.rows[0]) {
          await client.query("COMMIT");
          const prev = exists.rows[0];
          const prevCost = prev.cost_micro_inr === null ? null : Number(prev.cost_micro_inr);
          return {
            duplicate: true,
            status: prev.status,
            costMicroInr: prevCost,
            costStatus:
              prev.status === "pending"
                ? "pending"
                : prev.status === "unpriced"
                  ? "unpriced"
                  : prevCost === 0
                    ? "confirmed_zero"
                    : "settled",
            overageFlagged: prev.overage_flagged,
          };
        }

        const status: SettleAttemptResult["status"] = !input.billable
          ? "not_billable"
          : input.uncertainOrMissingUsage ||
              input.promptTokens === null ||
              input.completionTokens === null
            ? "pending"
            : !input.price
              ? "unpriced"
              : "settled";

        const totalTokens =
          input.promptTokens !== null && input.completionTokens !== null
            ? input.totalTokens ?? input.promptTokens + input.completionTokens
            : null;
        const costMicroInr =
          status === "not_billable"
            ? 0
            : status === "settled" && input.price && input.promptTokens !== null && input.completionTokens !== null
              ? computeCostMicroInr({
                  promptTokens: input.promptTokens,
                  completionTokens: input.completionTokens,
                  price: input.price,
                })
              : null;

        let overageFlagged = false;
        if (input.reservationId) {
          const rRes = await client.query<{
            reserved_tokens: string;
            reserved_micro_inr: string;
            settled_tokens: string;
            settled_micro_inr: string;
          }>(
            `SELECT reserved_tokens, reserved_micro_inr, settled_tokens, settled_micro_inr
             FROM budget_reservations WHERE id = $1 FOR UPDATE`,
            [input.reservationId],
          );
          const rRow = rRes.rows[0];
          if (rRow) {
            const nextTokens = Number(rRow.settled_tokens) + (totalTokens ?? 0);
            const nextCost = Number(rRow.settled_micro_inr) + (costMicroInr ?? 0);
            overageFlagged =
              nextTokens > Number(rRow.reserved_tokens) ||
              nextCost > Number(rRow.reserved_micro_inr);

            if (status === "pending") {
              await client.query(
                `UPDATE budget_reservations SET status = 'pending_hold', updated_at = now() WHERE id = $1`,
                [input.reservationId],
              );
            } else if (status === "settled" || status === "unpriced") {
              await client.query(
                `UPDATE budget_reservations
                 SET settled_tokens = $2, settled_micro_inr = $3, updated_at = now()
                 WHERE id = $1`,
                [input.reservationId, nextTokens, nextCost],
              );
              await client.query(
                `UPDATE team_budget_periods
                 SET spent_tokens = spent_tokens + $3,
                     spent_micro_inr = spent_micro_inr + $4,
                     updated_at = now()
                 WHERE team_id = $1 AND period_key = $2`,
                [input.teamId, input.periodKey, totalTokens ?? 0, costMicroInr ?? 0],
              );
            }
          }
        }

        await client.query(
          `INSERT INTO usage_attempts (
            attempt_id, attempt_kind, reservation_id, team_id, request_id, period_key,
            provider, model, price_revision_id, fx_revision,
            prompt_tokens, completion_tokens, total_tokens, cost_micro_inr,
            status, overage_flagged
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            input.attemptId,
            input.attemptKind ?? "primary",
            input.reservationId,
            input.teamId,
            input.requestId,
            input.periodKey,
            input.provider,
            input.model,
            input.price?.id ?? null,
            input.price?.fxRevision ?? null,
            input.promptTokens,
            input.completionTokens,
            totalTokens,
            costMicroInr,
            status,
            overageFlagged,
          ],
        );

        await client.query("COMMIT");
        return {
          duplicate: false,
          status,
          costMicroInr,
          costStatus:
            status === "pending"
              ? "pending"
              : status === "unpriced"
                ? "unpriced"
                : costMicroInr === 0
                  ? "confirmed_zero"
                  : "settled",
          overageFlagged,
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async finalizeReservation(reservationId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const rRes = await client.query<{
          team_id: string;
          period_key: string;
          reserved_tokens: string;
          reserved_micro_inr: string;
          settled_tokens: string;
          settled_micro_inr: string;
          status: string;
        }>(
          `SELECT team_id, period_key, reserved_tokens, reserved_micro_inr, settled_tokens, settled_micro_inr, status
           FROM budget_reservations WHERE id = $1 FOR UPDATE`,
          [reservationId],
        );
        const r = rRes.rows[0];
        if (!r || r.status !== "open") {
          await client.query("COMMIT");
          return;
        }
        await client.query(
          `UPDATE team_budget_periods
           SET reserved_tokens = GREATEST(0, reserved_tokens - $3),
               reserved_micro_inr = GREATEST(0, reserved_micro_inr - $4),
               updated_at = now()
           WHERE team_id = $1 AND period_key = $2`,
          [r.team_id, r.period_key, Number(r.reserved_tokens), Number(r.reserved_micro_inr)],
        );
        const nextStatus =
          Number(r.settled_tokens) > 0 || Number(r.settled_micro_inr) > 0
            ? "settled"
            : "released";
        await client.query(
          `UPDATE budget_reservations SET status = $2, updated_at = now() WHERE id = $1`,
          [reservationId, nextStatus],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async reconcilePendingAttempt(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const attRes = await client.query<{
          attempt_id: string;
          reservation_id: string | null;
          team_id: string;
          period_key: string;
          provider: ProviderId;
          model: string;
          price_revision_id: string | null;
          status: "settled" | "pending" | "unpriced" | "not_billable";
          cost_micro_inr: string | null;
          overage_flagged: boolean;
        }>(
          `SELECT attempt_id, reservation_id, team_id, period_key, provider, model,
                  price_revision_id, status, cost_micro_inr, overage_flagged
           FROM usage_attempts WHERE attempt_id = $1 FOR UPDATE`,
          [input.attemptId],
        );
        const att = attRes.rows[0];
        if (!att) {
          // 04A Phase 1 fix: recover open/pending budget_reservations hold even when
          // settlement failed BEFORE a usage_attempts row was persisted!
          const resvRes = await client.query<{
            id: string;
            team_id: string;
            request_id: string;
            attempt_id: string;
            attempt_kind: AttemptKind;
            price_revision_id: string | null;
            fx_revision: string | null;
            period_key: string;
            reserved_tokens: string;
            reserved_micro_inr: string;
            settled_tokens: string;
            settled_micro_inr: string;
            status: string;
          }>(
            `SELECT id, team_id, request_id, attempt_id, attempt_kind,
                    price_revision_id, fx_revision, period_key,
                    reserved_tokens, reserved_micro_inr, settled_tokens, settled_micro_inr, status
             FROM budget_reservations WHERE attempt_id = $1 FOR UPDATE`,
            [input.attemptId],
          );
          const orphan = resvRes.rows[0];
          if (!orphan) {
            await client.query("COMMIT");
            return {
              found: false,
              duplicate: false,
              status: "not_pending",
              periodKey: null,
              costMicroInr: null,
              costStatus: null,
              overageFlagged: false,
            };
          }
          if (orphan.status !== "open" && orphan.status !== "pending_hold") {
            await client.query("COMMIT");
            const prevCost = Number(orphan.settled_micro_inr);
            return {
              found: true,
              duplicate: true,
              status: orphan.status === "released" ? "not_billable" : "settled",
              periodKey: orphan.period_key,
              costMicroInr: prevCost,
              costStatus: prevCost === 0 ? "confirmed_zero" : "settled",
              overageFlagged:
                Number(orphan.settled_tokens) > Number(orphan.reserved_tokens) ||
                prevCost > Number(orphan.reserved_micro_inr),
            };
          }

          let pinnedPrice: PriceRevision | null = null;
          if (orphan.price_revision_id) {
            const pRes = await client.query<{
              id: string;
              provider: ProviderId;
              model: string;
              prompt_micro_inr_per_1k: number;
              completion_micro_inr_per_1k: number;
              fx_revision: string;
            }>(
              `SELECT id, provider, model, prompt_micro_inr_per_1k, completion_micro_inr_per_1k, fx_revision
               FROM price_revisions WHERE id = $1 LIMIT 1`,
              [orphan.price_revision_id],
            );
            const pr = pRes.rows[0];
            if (pr) {
              pinnedPrice = {
                id: pr.id,
                provider: pr.provider,
                model: pr.model,
                promptMicroInrPer1k: pr.prompt_micro_inr_per_1k,
                completionMicroInrPer1k: pr.completion_micro_inr_per_1k,
                fxRevision: pr.fx_revision,
              };
            }
          }

          if (input.resolution === "confirmed_zero") {
            await client.query(
              `INSERT INTO usage_attempts (
                 attempt_id, attempt_kind, reservation_id, team_id, request_id, period_key,
                 provider, model, price_revision_id, fx_revision,
                 cost_micro_inr, status, overage_flagged, reconciled_at, reconciliation_note
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,'not_billable',false,now(),$11)
               ON CONFLICT (attempt_id) DO NOTHING`,
              [
                input.attemptId,
                orphan.attempt_kind,
                orphan.id,
                orphan.team_id,
                orphan.request_id,
                orphan.period_key,
                pinnedPrice?.provider ?? "openai",
                pinnedPrice?.model ?? "unknown",
                orphan.price_revision_id,
                orphan.fx_revision,
                input.note ?? "recovered_open_hold_confirmed_zero",
              ],
            );
            await client.query(
              `UPDATE team_budget_periods
               SET reserved_tokens = GREATEST(0, reserved_tokens - $3),
                   reserved_micro_inr = GREATEST(0, reserved_micro_inr - $4),
                   updated_at = now()
               WHERE team_id = $1 AND period_key = $2`,
              [
                orphan.team_id,
                orphan.period_key,
                Number(orphan.reserved_tokens),
                Number(orphan.reserved_micro_inr),
              ],
            );
            await client.query(
              `UPDATE budget_reservations SET status = 'released', updated_at = now() WHERE id = $1`,
              [orphan.id],
            );
            await client.query("COMMIT");
            return {
              found: true,
              duplicate: false,
              status: "not_billable",
              periodKey: orphan.period_key,
              costMicroInr: 0,
              costStatus: "confirmed_zero",
              overageFlagged: false,
            };
          }

          const promptTokens = input.promptTokens ?? null;
          const completionTokens = input.completionTokens ?? null;
          if (promptTokens === null || completionTokens === null) {
            throw new Error(
              "late_usage reconciliation requires non-null promptTokens and completionTokens.",
            );
          }
          const totalTokens = input.totalTokens ?? promptTokens + completionTokens;
          const nextStatus: "settled" | "unpriced" = pinnedPrice
            ? "settled"
            : "unpriced";
          const costMicroInr = pinnedPrice
            ? computeCostMicroInr({ promptTokens, completionTokens, price: pinnedPrice })
            : null;
          const overageFlagged =
            totalTokens > Number(orphan.reserved_tokens) ||
            (costMicroInr !== null &&
              costMicroInr > Number(orphan.reserved_micro_inr));

          await client.query(
            `INSERT INTO usage_attempts (
               attempt_id, attempt_kind, reservation_id, team_id, request_id, period_key,
               provider, model, price_revision_id, fx_revision,
               prompt_tokens, completion_tokens, total_tokens, cost_micro_inr,
               status, overage_flagged, reconciled_at, reconciliation_note
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now(),$17)`,
            [
              input.attemptId,
              orphan.attempt_kind,
              orphan.id,
              orphan.team_id,
              orphan.request_id,
              orphan.period_key,
              pinnedPrice?.provider ?? "openai",
              pinnedPrice?.model ?? "unknown",
              orphan.price_revision_id,
              orphan.fx_revision,
              promptTokens,
              completionTokens,
              totalTokens,
              costMicroInr,
              nextStatus,
              overageFlagged,
              input.note ?? "recovered_open_hold_late_usage",
            ],
          );
          await client.query(
            `UPDATE team_budget_periods
             SET spent_tokens = spent_tokens + $3,
                 spent_micro_inr = spent_micro_inr + $4,
                 reserved_tokens = GREATEST(0, reserved_tokens - $5),
                 reserved_micro_inr = GREATEST(0, reserved_micro_inr - $6),
                 updated_at = now()
             WHERE team_id = $1 AND period_key = $2`,
            [
              orphan.team_id,
              orphan.period_key,
              totalTokens,
              costMicroInr ?? 0,
              Number(orphan.reserved_tokens),
              Number(orphan.reserved_micro_inr),
            ],
          );
          await client.query(
            `UPDATE budget_reservations
             SET settled_tokens = $2, settled_micro_inr = $3,
                 status = 'settled', updated_at = now()
             WHERE id = $1`,
            [orphan.id, totalTokens, costMicroInr ?? 0],
          );
          await client.query("COMMIT");
          return {
            found: true,
            duplicate: false,
            status: nextStatus,
            periodKey: orphan.period_key,
            costMicroInr,
            costStatus:
              nextStatus === "unpriced"
                ? "unpriced"
                : costMicroInr === 0
                  ? "confirmed_zero"
                  : "settled",
            overageFlagged,
          };
        }
        if (att.status !== "pending") {
          await client.query("COMMIT");
          const prevCost =
            att.cost_micro_inr === null ? null : Number(att.cost_micro_inr);
          return {
            found: true,
            duplicate: true,
            status: att.status,
            periodKey: att.period_key,
            costMicroInr: prevCost,
            costStatus:
              att.status === "unpriced"
                ? "unpriced"
                : prevCost === 0
                  ? "confirmed_zero"
                  : "settled",
            overageFlagged: att.overage_flagged,
          };
        }

        let rRow: {
          reserved_tokens: string;
          reserved_micro_inr: string;
          settled_tokens: string;
          settled_micro_inr: string;
          status: string;
        } | null = null;
        if (att.reservation_id) {
          const rRes = await client.query<{
            reserved_tokens: string;
            reserved_micro_inr: string;
            settled_tokens: string;
            settled_micro_inr: string;
            status: string;
          }>(
            `SELECT reserved_tokens, reserved_micro_inr, settled_tokens, settled_micro_inr, status
             FROM budget_reservations WHERE id = $1 FOR UPDATE`,
            [att.reservation_id],
          );
          rRow = rRes.rows[0] ?? null;
        }

        if (input.resolution === "confirmed_zero") {
          await client.query(
            `UPDATE usage_attempts
             SET status = 'not_billable', cost_micro_inr = 0,
                 reconciled_at = now(), reconciliation_note = $2
             WHERE attempt_id = $1`,
            [input.attemptId, input.note ?? "confirmed_not_billable"],
          );
          if (att.reservation_id && rRow && rRow.status === "pending_hold") {
            await client.query(
              `UPDATE team_budget_periods
               SET reserved_tokens = GREATEST(0, reserved_tokens - $3),
                   reserved_micro_inr = GREATEST(0, reserved_micro_inr - $4),
                   updated_at = now()
               WHERE team_id = $1 AND period_key = $2`,
              [
                att.team_id,
                att.period_key,
                Number(rRow.reserved_tokens),
                Number(rRow.reserved_micro_inr),
              ],
            );
            const nextResStatus =
              Number(rRow.settled_tokens) > 0 ||
              Number(rRow.settled_micro_inr) > 0
                ? "settled"
                : "released";
            await client.query(
              `UPDATE budget_reservations SET status = $2, updated_at = now() WHERE id = $1`,
              [att.reservation_id, nextResStatus],
            );
          }
          await client.query("COMMIT");
          return {
            found: true,
            duplicate: false,
            status: "not_billable",
            periodKey: att.period_key,
            costMicroInr: 0,
            costStatus: "confirmed_zero",
            overageFlagged: false,
          };
        }

        const promptTokens = input.promptTokens ?? null;
        const completionTokens = input.completionTokens ?? null;
        if (promptTokens === null || completionTokens === null) {
          throw new Error(
            "late_usage reconciliation requires non-null promptTokens and completionTokens.",
          );
        }
        const totalTokens =
          input.totalTokens ?? promptTokens + completionTokens;

        let price: PriceRevision | null = null;
        if (att.price_revision_id) {
          const pRes = await client.query<{
            id: string;
            provider: ProviderId;
            model: string;
            prompt_micro_inr_per_1k: number;
            completion_micro_inr_per_1k: number;
            fx_revision: string;
          }>(
            `SELECT id, provider, model, prompt_micro_inr_per_1k, completion_micro_inr_per_1k, fx_revision
             FROM price_revisions WHERE id = $1 LIMIT 1`,
            [att.price_revision_id],
          );
          const pr = pRes.rows[0];
          if (pr) {
            price = {
              id: pr.id,
              provider: pr.provider,
              model: pr.model,
              promptMicroInrPer1k: pr.prompt_micro_inr_per_1k,
              completionMicroInrPer1k: pr.completion_micro_inr_per_1k,
              fxRevision: pr.fx_revision,
            };
          }
        }

        const nextStatus: "settled" | "unpriced" = price
          ? "settled"
          : "unpriced";
        const costMicroInr = price
          ? computeCostMicroInr({ promptTokens, completionTokens, price })
          : null;
        const overageFlagged = rRow
          ? Number(rRow.settled_tokens) + totalTokens >
              Number(rRow.reserved_tokens) ||
            (costMicroInr !== null &&
              Number(rRow.settled_micro_inr) + costMicroInr >
                Number(rRow.reserved_micro_inr))
          : false;

        await client.query(
          `UPDATE usage_attempts
           SET prompt_tokens = $2, completion_tokens = $3, total_tokens = $4,
               cost_micro_inr = $5, status = $6, overage_flagged = $7,
               reconciled_at = now(), reconciliation_note = $8
           WHERE attempt_id = $1`,
          [
            input.attemptId,
            promptTokens,
            completionTokens,
            totalTokens,
            costMicroInr,
            nextStatus,
            overageFlagged,
            input.note ?? "reconciled_late_usage",
          ],
        );

        await client.query(
          `UPDATE team_budget_periods
           SET spent_tokens = spent_tokens + $3,
               spent_micro_inr = spent_micro_inr + $4,
               reserved_tokens = GREATEST(0, reserved_tokens - $5),
               reserved_micro_inr = GREATEST(0, reserved_micro_inr - $6),
               updated_at = now()
           WHERE team_id = $1 AND period_key = $2`,
          [
            att.team_id,
            att.period_key,
            totalTokens,
            costMicroInr ?? 0,
            rRow && rRow.status === "pending_hold"
              ? Number(rRow.reserved_tokens)
              : 0,
            rRow && rRow.status === "pending_hold"
              ? Number(rRow.reserved_micro_inr)
              : 0,
          ],
        );

        if (att.reservation_id && rRow) {
          await client.query(
            `UPDATE budget_reservations
             SET settled_tokens = settled_tokens + $2,
                 settled_micro_inr = settled_micro_inr + $3,
                 status = 'settled',
                 updated_at = now()
             WHERE id = $1`,
            [att.reservation_id, totalTokens, costMicroInr ?? 0],
          );
        }

        await client.query("COMMIT");
        return {
          found: true,
          duplicate: false,
          status: nextStatus,
          periodKey: att.period_key,
          costMicroInr,
          costStatus:
            nextStatus === "unpriced"
              ? "unpriced"
              : costMicroInr === 0
                ? "confirmed_zero"
                : "settled",
          overageFlagged,
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async listPendingHolds(teamIdFilter) {
      const res = await pool.query<{
        id: string;
        attempt_id: string | null;
        attempt_kind: AttemptKind;
        team_id: string;
        request_id: string;
        period_key: string;
        reserved_tokens: string;
        reserved_micro_inr: string;
        status: "open" | "pending_hold";
        created_at: Date;
      }>(
        teamIdFilter
          ? `SELECT id, attempt_id, attempt_kind, team_id, request_id, period_key,
                    reserved_tokens, reserved_micro_inr, status, created_at
             FROM budget_reservations
             WHERE team_id = $1 AND status IN ('open', 'pending_hold')
             ORDER BY created_at ASC`
          : `SELECT id, attempt_id, attempt_kind, team_id, request_id, period_key,
                    reserved_tokens, reserved_micro_inr, status, created_at
             FROM budget_reservations
             WHERE status IN ('open', 'pending_hold')
             ORDER BY created_at ASC`,
        teamIdFilter ? [teamIdFilter] : [],
      );
      return res.rows.map((r) => ({
        reservationId: r.id,
        attemptId: r.attempt_id,
        attemptKind: r.attempt_kind,
        teamId: r.team_id,
        requestId: r.request_id,
        periodKey: r.period_key,
        reservedTokens: Number(r.reserved_tokens),
        reservedMicroInr: Number(r.reserved_micro_inr),
        status: r.status,
        createdAtIso: r.created_at.toISOString(),
      }));
    },

    async getSummary(teamId, periodKeyOverride) {
      const info = getUtcPeriodInfo(clock.now());
      const periodKey = periodKeyOverride ?? info.periodKey;
      const pRes = await pool.query<{
        reset_at: Date;
        token_limit: number | null;
        micro_inr_limit: string | null;
        reserved_tokens: string;
        spent_tokens: string;
        reserved_micro_inr: string;
        spent_micro_inr: string;
      }>(
        `SELECT reset_at, token_limit, micro_inr_limit, reserved_tokens, spent_tokens, reserved_micro_inr, spent_micro_inr
         FROM team_budget_periods WHERE team_id = $1 AND period_key = $2`,
        [teamId, periodKey],
      );
      const p = pRes.rows[0];
      const holdRes = await pool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM budget_reservations
         WHERE team_id = $1 AND period_key = $2 AND status = 'pending_hold'`,
        [teamId, periodKey],
      );
      const ovRes = await pool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM usage_attempts
         WHERE team_id = $1 AND period_key = $2 AND overage_flagged = true`,
        [teamId, periodKey],
      );
      return {
        teamId,
        periodKey,
        resetAtIso: p ? p.reset_at.toISOString() : info.resetAtIso,
        tokenLimit: p?.token_limit ?? null,
        microInrLimit: p?.micro_inr_limit ? Number(p.micro_inr_limit) : null,
        reservedTokens: p ? Number(p.reserved_tokens) : 0,
        spentTokens: p ? Number(p.spent_tokens) : 0,
        reservedMicroInr: p ? Number(p.reserved_micro_inr) : 0,
        spentMicroInr: p ? Number(p.spent_micro_inr) : 0,
        pendingHoldCount: Number(holdRes.rows[0]?.c ?? 0),
        overageCount: Number(ovRes.rows[0]?.c ?? 0),
      };
    },
  };
}
