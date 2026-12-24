import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TraceEventV2 } from "@veyra/contracts";
import type { AuthenticatedKeyRecord } from "@veyra/db";
import {
  createGroqAdapter,
  createOpenAiAdapter,
} from "@veyra/provider-adapters";
import {
  createMemoryBudgetLedger,
  getUtcPeriodInfo,
  type PriceRevision,
} from "./accounting.js";
import type { Clock } from "./clock.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

function createFakeClock(startMs = Date.UTC(2026, 11, 15, 12, 0, 0)): Clock & {
  advance: (ms: number) => void;
} {
  let now = startMs;
  return {
    now: () => now,
    random: () => 0.1,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

// Cheap primary (openai), costly backup (groq)
const PRICES: PriceRevision[] = [
  {
    id: "pr_cheap_primary",
    provider: "openai",
    model: "cheap-model",
    promptMicroInrPer1k: 100,
    completionMicroInrPer1k: 100,
    fxRevision: "fx-2026-12-01",
  },
  {
    id: "pr_costly_backup",
    provider: "groq",
    model: "costly-model",
    promptMicroInrPer1k: 50_000,
    completionMicroInrPer1k: 50_000,
    fxRevision: "fx-2026-12-01",
  },
];

describe("03C Phase A accounting regression tests", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  const listen = (handler: (req: IncomingMessage, res: ServerResponse) => void) =>
    new Promise<number>((resolve) => {
      const srv = createServer(handler);
      srv.listen(0, "127.0.0.1", () => {
        closers.push(() => new Promise<void>((r) => srv.close(() => r())));
        resolve((srv.address() as AddressInfo).port);
      });
    });

  it("refuses costly backup dispatch when budget only covers cheap primary", async () => {
    let primaryHits = 0;
    let backupHits = 0;

    const primaryPort = await listen((req, res) => {
      primaryHits += 1;
      req.resume();
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "down" } }));
    });
    const backupPort = await listen((req, res) => {
      backupHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "costly-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });

    const clock = createFakeClock();
    const ledger = createMemoryBudgetLedger(clock, PRICES);
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: { publish: () => Promise.resolve() },
    });

    // Cheap primary estimate is ~10 micro-INR; costly backup estimate is ~2,000+ micro-INR.
    // Set cap to 100 micro-INR so primary fits but backup MUST be refused BEFORE dispatch.
    const identity: AuthenticatedKeyRecord = {
      keyId: "k1",
      teamId: "t_budget",
      teamSlug: "budget-team",
      teamName: "Budget Team",
      environment: "local",
      defaultProvider: "openai",
      defaultModel: "cheap-model",
      budgetMicroInr: 100,
      allowedModels: [
        { provider: "openai", model: "cheap-model" },
        { provider: "groq", model: "costly-model" },
      ],
    };

    const app = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(identity) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${primaryPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${backupPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: ledger,
      clock,
    });
    closers.push(() => app.close());

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_budget_test_key" },
      payload: {
        model: "auto",
        max_tokens: 20,
        messages: [{ role: "user", content: "hi" }],
      },
    });

    expect(primaryHits).toBe(2);
    expect(backupHits).toBe(0);
    expect(res.statusCode).toBe(429);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("inr_budget_exceeded");
    const summary = await ledger.getSummary("t_budget");
    expect(summary.reservedMicroInr).toBe(0);
    expect(summary.pendingHoldCount).toBe(0);
  });

  it("refuses unpriced backup candidate on an INR-capped route without dispatching it", async () => {
    let primaryHits = 0;
    let backupHits = 0;

    const primaryPort = await listen((req, res) => {
      primaryHits += 1;
      req.resume();
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "down" } }));
    });
    const backupPort = await listen((req, res) => {
      backupHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "unpriced-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });

    const clock = createFakeClock();
    const primaryPrice = PRICES[0];
    if (!primaryPrice) throw new Error("missing primary test price");
    // Only openai:cheap-model is priced; groq:unpriced-backup has NO price revision!
    const ledger = createMemoryBudgetLedger(clock, [primaryPrice]);
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: { publish: () => Promise.resolve() },
    });

    const app = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "k2",
            teamId: "t_unpriced_b",
            teamSlug: "ub",
            teamName: "UB",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "cheap-model",
            budgetMicroInr: 1_000_000,
            allowedModels: [
              { provider: "openai", model: "cheap-model" },
              { provider: "groq", model: "unpriced-backup" },
            ],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${primaryPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${backupPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: ledger,
      clock,
    });
    closers.push(() => app.close());

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_unpriced_backup_key" },
      payload: {
        model: "auto",
        max_tokens: 20,
        messages: [{ role: "user", content: "hi" }],
      },
    });

    expect(primaryHits).toBe(2);
    expect(backupHits).toBe(0);
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("pricing_unavailable");
  });

  it("keeps uncertain hold on primary timeout, independently reserves backup when capacity suffices, and refuses backup when capacity does not", async () => {
    let backupHits = 0;
    const timeoutPort = await listen((req) => {
      req.resume();
      // Never respond -> forces first-event timeout after possible dispatch.
    });
    const backupPort = await listen((req, res) => {
      backupHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "backup-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });

    const clock = createFakeClock();
    const prices: PriceRevision[] = [
      {
        id: "pr_o",
        provider: "openai",
        model: "m1",
        promptMicroInrPer1k: 1000,
        completionMicroInrPer1k: 1000,
        fxRevision: "fx-1",
      },
      {
        id: "pr_g",
        provider: "groq",
        model: "m2",
        promptMicroInrPer1k: 1000,
        completionMicroInrPer1k: 1000,
        fxRevision: "fx-1",
      },
    ];

    // Case 1: Sufficient budget for BOTH primary hold AND backup reservation.
    const ledgerEnough = createMemoryBudgetLedger(clock, prices);
    const events: TraceEventV2[] = [];
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: {
        publish: (ev) => {
          events.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });

    const appEnough = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "kt1",
            teamId: "t_enough",
            teamSlug: "enough",
            teamName: "Enough",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "m1",
            budgetMicroInr: 10_000,
            allowedModels: [
              { provider: "openai", model: "m1" },
              { provider: "groq", model: "m2" },
            ],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${timeoutPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${backupPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: ledgerEnough,
      firstEventTimeoutMs: 120,
      requestTimeoutMs: 2000,
      clock,
    });
    closers.push(() => appEnough.close());

    const r1 = await appEnough.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_timeout_enough_key" },
      payload: {
        model: "auto",
        max_tokens: 20,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(r1.statusCode).toBe(200);
    expect(backupHits).toBe(1);

    const summaryEnough = await ledgerEnough.getSummary("t_enough");
    // Primary timed out twice (initial + retry) -> BOTH uncertain dispatches retain durable pending holds!
    // Backup settled -> 20 tokens / 20 micro-INR spent!
    expect(summaryEnough.pendingHoldCount).toBe(2);
    expect(summaryEnough.reservedMicroInr).toBeGreaterThan(0);
    expect(summaryEnough.spentTokens).toBe(20);
    expect(summaryEnough.spentMicroInr).toBe(20);
    await traceBuffer.flush();
    expect(events[0]?.costStatus).toBe("pending");

    // Case 2: Insufficient budget for second reservation after primary timeout holds capacity.
    // Estimate for 1 attempt with max_tokens=20 is ~35 tokens -> 35 micro-INR. Cap at 50 micro-INR.
    backupHits = 0;
    const ledgerTight = createMemoryBudgetLedger(clock, prices);
    const appTight = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "kt2",
            teamId: "t_tight",
            teamSlug: "tight",
            teamName: "Tight",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "m1",
            budgetMicroInr: 50,
            allowedModels: [
              { provider: "openai", model: "m1" },
              { provider: "groq", model: "m2" },
            ],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${timeoutPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${backupPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: ledgerTight,
      firstEventTimeoutMs: 120,
      requestTimeoutMs: 2000,
      clock,
    });
    closers.push(() => appTight.close());

    const r2 = await appTight.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_timeout_tight_key" },
      payload: {
        model: "auto",
        max_tokens: 20,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(backupHits).toBe(0);
    expect(r2.statusCode).toBe(429);
    const summaryTight = await ledgerTight.getSummary("t_tight");
    // Tight budget holds the first timeout attempt and refuses the retry before a second dispatch or backup!
    expect(summaryTight.pendingHoldCount).toBe(1);
    expect(summaryTight.reservedMicroInr).toBeGreaterThan(0);
    expect(getUtcPeriodInfo(clock.now()).periodKey).toBe(summaryTight.periodKey);
  });

  it("reconciles pending holds idempotently using original period and pinned price, and preserves holds on settlement error", async () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 31, 23, 59, 0));
    const ledger = createMemoryBudgetLedger(clock, PRICES);
    const decPeriod = getUtcPeriodInfo(clock.now()).periodKey;

    const primaryPrice = PRICES[0];
    if (!primaryPrice) throw new Error("missing primary test price");
    const r1 = await ledger.reserve({
      teamId: "t_rec",
      requestId: "req_rec_1",
      attemptId: "att_rec_1",
      attemptKind: "primary",
      priceRevisionId: primaryPrice.id,
      fxRevision: primaryPrice.fxRevision,
      tokenLimit: 1000,
      microInrLimit: 10_000,
      estimatedTokens: 100,
      estimatedMicroInr: 100,
    });
    expect(r1.allowed).toBe(true);
    if (!r1.allowed) return;

    // Uncertain timeout settlement -> retains pending hold!
    const s1 = await ledger.settleAttempt({
      attemptId: "att_rec_1",
      attemptKind: "primary",
      reservationId: r1.reservation.id,
      teamId: "t_rec",
      requestId: "req_rec_1",
      periodKey: r1.reservation.periodKey,
      provider: "openai",
      model: "cheap-model",
      price: primaryPrice,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      billable: true,
      uncertainOrMissingUsage: true,
    });
    expect(s1.status).toBe("pending");

    const holds = await ledger.listPendingHolds("t_rec");
    expect(holds).toHaveLength(1);
    expect(holds[0]?.attemptId).toBe("att_rec_1");

    // Advance clock into next month BEFORE late usage reconciliation!
    clock.advance(120_000);
    expect(getUtcPeriodInfo(clock.now()).periodKey).toBe("2027-01");

    // Concurrent duplicate reconciliations must charge ONLY ONCE into original period (2026-12)!
    const [recA, recB] = await Promise.all([
      ledger.reconcilePendingAttempt({
        attemptId: "att_rec_1",
        resolution: "late_usage",
        promptTokens: 50,
        completionTokens: 50,
        totalTokens: 100,
        note: "provider_invoice_sync",
      }),
      ledger.reconcilePendingAttempt({
        attemptId: "att_rec_1",
        resolution: "late_usage",
        promptTokens: 50,
        completionTokens: 50,
        totalTokens: 100,
        note: "provider_invoice_sync",
      }),
    ]);
    const nonDupCount = [recA, recB].filter((x) => !x.duplicate).length;
    expect(nonDupCount).toBe(1);

    const decAfter = await ledger.getSummary("t_rec", decPeriod);
    const janAfter = await ledger.getSummary("t_rec", "2027-01");
    expect(decAfter.spentTokens).toBe(100);
    expect(decAfter.spentMicroInr).toBe(10); // (50*100 + 50*100)/1000
    expect(decAfter.reservedMicroInr).toBe(0);
    expect(decAfter.pendingHoldCount).toBe(0);
    expect(janAfter.spentTokens).toBe(0);

    // Also test confirmed_zero release on a second pending hold.
    const r2 = await ledger.reserve({
      teamId: "t_rec",
      requestId: "req_rec_2",
      attemptId: "att_rec_2",
      attemptKind: "primary",
      priceRevisionId: primaryPrice.id,
      fxRevision: primaryPrice.fxRevision,
      tokenLimit: 1000,
      microInrLimit: 10_000,
      estimatedTokens: 50,
      estimatedMicroInr: 50,
    });
    expect(r2.allowed).toBe(true);
    if (!r2.allowed) return;
    await ledger.settleAttempt({
      attemptId: "att_rec_2",
      attemptKind: "primary",
      reservationId: r2.reservation.id,
      teamId: "t_rec",
      requestId: "req_rec_2",
      periodKey: r2.reservation.periodKey,
      provider: "openai",
      model: "cheap-model",
      price: primaryPrice,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      billable: true,
      uncertainOrMissingUsage: true,
    });
    const rel = await ledger.reconcilePendingAttempt({
      attemptId: "att_rec_2",
      resolution: "confirmed_zero",
      note: "confirmed_dropped_before_execution",
    });
    expect(rel.status).toBe("not_billable");
    expect(rel.costStatus).toBe("confirmed_zero");
    expect(await ledger.listPendingHolds("t_rec")).toHaveLength(0);
  });

  it("preserves open hold when settlement storage fails", async () => {
    const okPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });
    const clock = createFakeClock();
    const realLedger = createMemoryBudgetLedger(clock, PRICES);
    const failingSettleLedger = {
      ...realLedger,
      settleAttempt: () => Promise.reject(new Error("db_write_lost")),
    };
    const events: TraceEventV2[] = [];
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 8,
      publisher: {
        publish: (ev) => {
          events.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });
    const app = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "kfs",
            teamId: "t_fs",
            teamSlug: "fs",
            teamName: "FS",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "cheap-model",
            budgetMicroInr: 1000,
            allowedModels: [{ provider: "openai", model: "cheap-model" }],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${okPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: failingSettleLedger,
      clock,
    });
    closers.push(() => app.close());

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_fail_settle_key" },
      payload: {
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode).toBe(200);
    // Hold MUST remain open in ledger and trace must report pending!
    const holds = await realLedger.listPendingHolds("t_fs");
    expect(holds).toHaveLength(1);
    expect(holds[0]?.status).toBe("open");
    await traceBuffer.flush();
    expect(events[0]?.costStatus).toBe("pending");

    // 04A Phase 1 regression: recover open hold WITHOUT a usage_attempts row!
    const openAttemptId = holds[0]?.attemptId ?? "";
    expect(openAttemptId).not.toBe("");
    const [rec1, rec2] = await Promise.all([
      realLedger.reconcilePendingAttempt({
        attemptId: openAttemptId,
        resolution: "late_usage",
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        note: "recovered_after_failed_attempt_write",
      }),
      realLedger.reconcilePendingAttempt({
        attemptId: openAttemptId,
        resolution: "late_usage",
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        note: "recovered_after_failed_attempt_write",
      }),
    ]);
    expect([rec1, rec2].filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await realLedger.listPendingHolds("t_fs")).toHaveLength(0);
    const recoveredSummary = await realLedger.getSummary("t_fs");
    expect(recoveredSummary.spentTokens).toBe(20);
    expect(recoveredSummary.spentMicroInr).toBe(2);
    expect(recoveredSummary.reservedMicroInr).toBe(0);
  });
});
