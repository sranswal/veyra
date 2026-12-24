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
  computeCostMicroInr,
  createMemoryBudgetLedger,
  getUtcPeriodInfo,
  type PriceRevision,
} from "./accounting.js";
import type { Clock } from "./clock.js";
import { createMemoryEvalTeamProvisioner } from "./evalTeams.js";
import { createMemoryRateLimiter } from "./rateLimiter.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

function createFakeClock(startMs = Date.UTC(2026, 11, 15, 12, 0, 0)): Clock & {
  advance: (ms: number) => void;
} {
  let now = startMs;
  return {
    now: () => now,
    random: () => 0.25,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

const SAMPLE_PRICES: PriceRevision[] = [
  {
    id: "pr_openai_1",
    provider: "openai",
    model: "gpt-test",
    promptMicroInrPer1k: 2000,
    completionMicroInrPer1k: 4000,
    fxRevision: "fx-2026-12-01",
  },
  {
    id: "pr_groq_1",
    provider: "groq",
    model: "llama-test",
    promptMicroInrPer1k: 500,
    completionMicroInrPer1k: 1000,
    fxRevision: "fx-2026-12-01",
  },
];

describe("03B integer micro-INR arithmetic, concurrency, idempotency & period rollover", () => {
  it("rounds fractional micro-INR upward deterministically with zero float drift", () => {
    const cost = computeCostMicroInr({
      promptTokens: 1,
      completionTokens: 1,
      price: {
        id: "pr_frac",
        provider: "groq",
        model: "tiny",
        promptMicroInrPer1k: 1,
        completionMicroInrPer1k: 0,
        fxRevision: "fx-1",
      },
    });
    expect(cost).toBe(1); // ceil(1 / 1000) = 1 micro-INR
  });

  it("prevents concurrent oversubscription, ignores duplicate settlement, flags overage, and pins period across rollover", async () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 31, 23, 59, 50));
    const ledger = createMemoryBudgetLedger(clock, SAMPLE_PRICES);
    const decPeriod = getUtcPeriodInfo(clock.now()).periodKey;

    // Concurrent reservations against a 150-token cap: only 1 of 2 (100 tokens each) may succeed.
    const [r1, r2] = await Promise.all([
      ledger.reserve({
        teamId: "t1",
        requestId: "req_1",
        tokenLimit: 150,
        microInrLimit: 10_000,
        estimatedTokens: 100,
        estimatedMicroInr: 1000,
      }),
      ledger.reserve({
        teamId: "t1",
        requestId: "req_2",
        tokenLimit: 150,
        microInrLimit: 10_000,
        estimatedTokens: 100,
        estimatedMicroInr: 1000,
      }),
    ]);

    const allowedCount = [r1, r2].filter((r) => r.allowed).length;
    expect(allowedCount).toBe(1);
    const winner = r1.allowed ? r1.reservation : r2.allowed ? r2.reservation : null;
    expect(winner?.periodKey).toBe(decPeriod);
    if (!winner) return;

    // Roll clock across UTC midnight into 2027-01 BEFORE settling.
    clock.advance(20_000);
    expect(getUtcPeriodInfo(clock.now()).periodKey).toBe("2027-01");

    const price = await ledger.getPriceRevision("openai", "gpt-test");
    const s1 = await ledger.settleAttempt({
      attemptId: "att_dup",
      reservationId: winner.id,
      teamId: "t1",
      requestId: winner.requestId,
      periodKey: winner.periodKey,
      provider: "openai",
      model: "gpt-test",
      price,
      promptTokens: 80,
      completionTokens: 40, // 120 > 100 reserved -> overageFlagged!
      totalTokens: 120,
      billable: true,
      uncertainOrMissingUsage: false,
    });
    expect(s1.duplicate).toBe(false);
    expect(s1.overageFlagged).toBe(true);
    expect(s1.costMicroInr).toBe(320); // (80*2000 + 40*4000)/1000 = 320 micro-INR

    // Duplicate settlement must NOT double count.
    const s2 = await ledger.settleAttempt({
      attemptId: "att_dup",
      reservationId: winner.id,
      teamId: "t1",
      requestId: winner.requestId,
      periodKey: winner.periodKey,
      provider: "openai",
      model: "gpt-test",
      price,
      promptTokens: 80,
      completionTokens: 40,
      totalTokens: 120,
      billable: true,
      uncertainOrMissingUsage: false,
    });
    expect(s2.duplicate).toBe(true);
    await ledger.finalizeReservation(winner.id);

    // Spend settled into ORIGINAL 2026-12 period, NOT 2027-01.
    const decSummary = await ledger.getSummary("t1", decPeriod);
    const janSummary = await ledger.getSummary("t1", "2027-01");
    expect(decSummary.spentTokens).toBe(120);
    expect(decSummary.spentMicroInr).toBe(320);
    expect(decSummary.reservedTokens).toBe(0);
    expect(decSummary.overageCount).toBe(1);
    expect(janSummary.spentTokens).toBe(0);
  });
});

describe("03B gateway eval hook, RPM, budgets, per-team policies, and split deadlines", () => {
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

  it("supports POST /api/eval/team exact contract, rpm=2 rolling window, zero budget, blocked_topics round-trip, and chaos accounting", async () => {
    let upstreamHits = 0;
    const groqPort = await listen((req, res) => {
      upstreamHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "groq ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });
    const openAiPort = await listen((req, res) => {
      upstreamHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "openai ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });

    const clock = createFakeClock();
    const identities = new Map<string, AuthenticatedKeyRecord>();
    const events: TraceEventV2[] = [];
    const ledger = createMemoryBudgetLedger(clock, SAMPLE_PRICES);
    const rateLimiter = createMemoryRateLimiter(clock);
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 32,
      publisher: {
        // Deliberately fail trace queue to prove accounting stays independent!
        publish: (ev) => {
          events.push(ev as TraceEventV2);
          return Promise.reject(new Error("queue_down"));
        },
      },
    });

    const app = buildGatewayServer({
      authenticator: {
        authenticate: (k) => Promise.resolve(identities.get(k) ?? null),
      },
      adapters: {
        openai: createOpenAiAdapter({
          apiKey: "sk-test",
          baseUrl: `http://127.0.0.1:${openAiPort}/v1`,
        }),
        groq: createGroqAdapter({
          apiKey: "gsk-test",
          baseUrl: `http://127.0.0.1:${groqPort}/v1`,
        }),
      },
      traceBuffer,
      rateLimiter,
      budgetLedger: ledger,
      evalTeamProvisioner: createMemoryEvalTeamProvisioner({
        clock,
        pepper: "0123456789abcdef0123456789abcdef",
        allowedModels: [
          { provider: "openai", model: "gpt-test" },
          { provider: "groq", model: "llama-test" },
        ],
        registerIdentity: (rawKey, id) => {
          identities.set(rawKey, id);
        },
      }),
      clock,
      evalEnabled: true,
    });
    closers.push(() => app.close());

    // Reject invalid negative/nonfinite budget_inr
    const bad = await app.inject({
      method: "POST",
      url: "/api/eval/team",
      payload: { budget_inr: -1 },
    });
    expect(bad.statusCode).toBe(400);

    // Exact {"api_key":"..."} contract and blocked_topics round-trip
    const createdRes = await app.inject({
      method: "POST",
      url: "/api/eval/team",
      payload: { rpm: 2, budget_inr: 1, blocked_topics: ["gambling"] },
    });
    expect(createdRes.statusCode).toBe(200);
    const createdBody = createdRes.json<Record<string, unknown>>();
    expect(Object.keys(createdBody)).toEqual(["api_key"]);
    const apiKey = String(createdBody.api_key);
    expect(identities.get(apiKey)?.blockedTopics).toEqual(["gambling"]);

    // Call 1 with chaos fallback consumes ONLY 1 RPM and bills ONLY groq!
    const c1 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "x-tomato-chaos": "fail-provider=openai",
      },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(c1.statusCode).toBe(200);

    // Call 2 allowed
    const c2 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(c2.statusCode).toBe(200);

    // Call 3 rejected with 429 rate_limit_exceeded_rpm + Retry-After
    const c3 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(c3.statusCode).toBe(429);
    expect(c3.headers["retry-after"]).toBeTruthy();
    expect(c3.json<{ error: { code: string } }>().error.code).toBe(
      "rate_limit_exceeded_rpm",
    );

    // Advance 61s -> window resets and call 4 succeeds
    clock.advance(61_000);
    const c4 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(c4.statusCode).toBe(200);

    // Ledger totals exact despite queue_down! (groq=15 + openai=60 + openai=60 = 135 micro-INR)
    const teamId = identities.get(apiKey)?.teamId ?? "";
    const summary = await ledger.getSummary(teamId);
    expect(summary.spentMicroInr).toBe(15 + 60 + 60);
    expect(summary.spentTokens).toBe(60);

    // Zero budget team must NEVER hit upstream
    const zeroTeam = await app.inject({
      method: "POST",
      url: "/api/eval/team",
      payload: { budget_inr: 0 },
    });
    const zeroKey = zeroTeam.json<{ api_key: string }>().api_key;
    const hitsBefore = upstreamHits;
    const blockedZero = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${zeroKey}` },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(blockedZero.statusCode).toBe(429);
    expect(blockedZero.json<{ error: { code: string } }>().error.code).toBe(
      "inr_budget_exceeded",
    );
    expect(upstreamHits).toBe(hitsBefore);

    await traceBuffer.flush();
    expect(traceBuffer.getStats().droppedCount).toBeGreaterThan(0);
  });

  it("routes two teams with different snapshot policies distinctly and fails closed on missing pricing or storage failure", async () => {
    let lastHit = "";
    const openAiPort = await listen((req, res) => {
      lastHit = "openai";
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "openai" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });
    const groqPort = await listen((req, res) => {
      lastHit = "groq";
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "groq" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });

    const identities = new Map<string, AuthenticatedKeyRecord>([
      [
        "vy_cheap_team_key",
        {
          keyId: "kc",
          teamId: "tc",
          teamSlug: "cheap",
          teamName: "Cheap",
          environment: "local",
          defaultProvider: "openai",
          defaultModel: "gpt-test",
          policy: "cheapest",
          allowedModels: [
            { provider: "openai", model: "gpt-test" },
            { provider: "groq", model: "llama-test" },
          ],
        },
      ],
      [
        "vy_quality_team_key",
        {
          keyId: "kq",
          teamId: "tq",
          teamSlug: "quality",
          teamName: "Quality",
          environment: "local",
          defaultProvider: "openai",
          defaultModel: "gpt-test",
          policy: "best_quality",
          allowedModels: [
            { provider: "openai", model: "gpt-test" },
            { provider: "groq", model: "llama-test" },
          ],
        },
      ],
      [
        "vy_unpriced_capped_key",
        {
          keyId: "ku",
          teamId: "tu",
          teamSlug: "unpriced",
          teamName: "Unpriced",
          environment: "local",
          defaultProvider: "openai",
          defaultModel: "unpriced-model",
          budgetMicroInr: 1_000_000,
          allowedModels: [{ provider: "openai", model: "unpriced-model" }],
        },
      ],
    ]);

    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: { publish: () => Promise.resolve() },
    });
    const app = buildGatewayServer({
      authenticator: {
        authenticate: (k) => Promise.resolve(identities.get(k) ?? null),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${openAiPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${groqPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: createMemoryBudgetLedger(createFakeClock(), SAMPLE_PRICES),
      candidateMetadata: {
        "openai:gpt-test": { approvedQualityScore: 0.95 },
        "groq:llama-test": { approvedQualityScore: 0.80 },
      },
    });
    closers.push(() => app.close());

    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_cheap_team_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(lastHit).toBe("groq");

    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_quality_team_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(lastHit).toBe("openai");

    // Missing price on INR-capped route must fail closed (503)
    const unpriced = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_unpriced_capped_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(unpriced.statusCode).toBe(503);
    expect(unpriced.json<{ error: { code: string } }>().error.code).toBe(
      "pricing_unavailable",
    );

    // Storage failure on rate limiter fails closed (503)
    const failLimiterApp = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "kr",
            teamId: "tr",
            teamSlug: "r",
            teamName: "R",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "gpt-test",
            rpmLimit: 5,
            allowedModels: [{ provider: "openai", model: "gpt-test" }],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${openAiPort}/v1` }),
      },
      traceBuffer,
      rateLimiter: {
        admit: () => Promise.reject(new Error("redis_down")),
      },
    });
    const rlFail = await failLimiterApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer any_valid_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(rlFail.statusCode).toBe(503);
    expect(rlFail.json<{ error: { code: string } }>().error.code).toBe(
      "rate_limiter_unavailable",
    );
    await failLimiterApp.close();
  });

  it("switches to backup when primary only sends heartbeats past firstEventTimeoutMs", async () => {
    const stalledPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write(": keep-alive\n\n");
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(": keep-alive\n\n");
      }, 40);
      req.on("close", () => clearInterval(timer));
    });
    const fastBackupPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"backup-stream"}}]}\n\n');
      res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });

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
    const ledger = createMemoryBudgetLedger(createFakeClock(), SAMPLE_PRICES);
    const app = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "ks",
            teamId: "ts",
            teamSlug: "stall",
            teamName: "Stall",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "gpt-test",
            allowedModels: [
              { provider: "openai", model: "gpt-test" },
              { provider: "groq", model: "llama-test" },
            ],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${stalledPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${fastBackupPort}/v1` }),
      },
      traceBuffer,
      budgetLedger: ledger,
      firstEventTimeoutMs: 120,
      idleTimeoutMs: 500,
      requestTimeoutMs: 3000,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());

    const port = (app.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer vy_stall_key",
      },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const text = await res.text();
    expect(text).toContain('"backup-stream"');
    expect((text.match(/data: \[DONE\]/g) ?? []).length).toBe(1);

    await traceBuffer.flush();
    expect(events[0]?.finalProvider).toBe("groq");
    expect(events[0]?.usedFallback).toBe(true);
    expect(events[0]?.attempts[0]?.errorCode).toBe("stream_first_event_timeout");
  });

  it("enforces disabled eval hook (404), empty eval body, independent key RPM, shared team budget, independent team budgets, missing usage pending hold, idle stall no-switch, and budget ledger failure (503)", async () => {
    let groqHits = 0;
    const missingUsagePort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "no-usage" }, finish_reason: "stop" }],
        }),
      );
    });
    const idleStallPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write('data: {"choices":[{"index":0,"delta":{"content":"started"}}]}\n\n');
      // Never sends another chunk, finish_reason, or [DONE].
    });
    const groqBackupPort = await listen((req, res) => {
      groqHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "backup" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 32,
      publisher: { publish: () => Promise.resolve() },
    });

    // 1. POST /api/eval/team returns 404 when TOMATO_EVAL_ENABLED=false
    const disabledApp = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(null) },
      adapters: {},
      traceBuffer,
      evalEnabled: false,
    });
    expect(
      (await disabledApp.inject({ method: "POST", url: "/api/eval/team" }))
        .statusCode,
    ).toBe(404);
    await disabledApp.close();

    // 2. Empty body succeeds when TOMATO_EVAL_ENABLED=true
    const clock = createFakeClock();
    const identities = new Map<string, AuthenticatedKeyRecord>();
    const ledger = createMemoryBudgetLedger(clock, SAMPLE_PRICES);
    const rateLimiter = createMemoryRateLimiter(clock);
    const events: TraceEventV2[] = [];
    const capturingBuffer = new NonBlockingTraceBuffer({
      capacity: 32,
      publisher: {
        publish: (ev) => {
          events.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });

    const multiKeyApp = buildGatewayServer({
      authenticator: {
        authenticate: (k) => Promise.resolve(identities.get(k) ?? null),
      },
      adapters: {
        openai: createOpenAiAdapter({
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${missingUsagePort}/v1`,
        }),
        groq: createGroqAdapter({
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${groqBackupPort}/v1`,
        }),
      },
      traceBuffer: capturingBuffer,
      rateLimiter,
      budgetLedger: ledger,
      evalTeamProvisioner: createMemoryEvalTeamProvisioner({
        clock,
        pepper: "0123456789abcdef0123456789abcdef",
        allowedModels: [{ provider: "openai", model: "gpt-test" }],
        registerIdentity: (rawKey, id) => {
          identities.set(rawKey, id);
        },
      }),
      clock,
      evalEnabled: true,
    });
    closers.push(() => multiKeyApp.close());

    const emptyTeamRes = await multiKeyApp.inject({
      method: "POST",
      url: "/api/eval/team",
    });
    expect(emptyTeamRes.statusCode).toBe(200);
    expect(Object.keys(emptyTeamRes.json<Record<string, unknown>>())).toEqual([
      "api_key",
    ]);

    // 3. Two keys in Team A share ONE token budget, independent RPM; Team B independent.
    identities.set("vy_teamA_key1", {
      keyId: "key_a1",
      teamId: "team_a",
      teamSlug: "alpha",
      teamName: "Alpha",
      environment: "local",
      defaultProvider: "openai",
      defaultModel: "gpt-test",
      rpmLimit: 1,
      tokenBudget: 80,
      budgetMicroInr: null,
      allowedModels: [{ provider: "openai", model: "gpt-test" }],
    });
    identities.set("vy_teamA_key2", {
      keyId: "key_a2",
      teamId: "team_a",
      teamSlug: "alpha",
      teamName: "Alpha",
      environment: "local",
      defaultProvider: "openai",
      defaultModel: "gpt-test",
      rpmLimit: 1,
      tokenBudget: 80,
      budgetMicroInr: null,
      allowedModels: [{ provider: "openai", model: "gpt-test" }],
    });
    identities.set("vy_teamB_key1", {
      keyId: "key_b1",
      teamId: "team_b",
      teamSlug: "beta",
      teamName: "Beta",
      environment: "local",
      defaultProvider: "openai",
      defaultModel: "gpt-test",
      rpmLimit: 5,
      tokenBudget: 500,
      budgetMicroInr: null,
      allowedModels: [{ provider: "openai", model: "gpt-test" }],
    });

    // Team A key 1 succeeds (missing usage retains durable pending_hold)
    const a1 = await multiKeyApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_teamA_key1" },
      payload: {
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(a1.statusCode).toBe(200);

    // Team A key 1 second call hits its own RPM=1 (429 rate_limit_exceeded_rpm)
    const a1Rpm = await multiKeyApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_teamA_key1" },
      payload: {
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(a1Rpm.statusCode).toBe(429);
    expect(a1Rpm.json<{ error: { code: string } }>().error.code).toBe(
      "rate_limit_exceeded_rpm",
    );

    // Team A key 2 is NOT blocked by key 1's RPM — it hits the SHARED team token budget (429 token_budget_exceeded)!
    const a2Token = await multiKeyApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_teamA_key2" },
      payload: {
        model: "auto",
        max_tokens: 50,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(a2Token.statusCode).toBe(429);
    expect(a2Token.json<{ error: { code: string } }>().error.code).toBe(
      "token_budget_exceeded",
    );

    // Team B is completely independent and succeeds!
    const b1 = await multiKeyApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_teamB_key1" },
      payload: {
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(b1.statusCode).toBe(200);
    expect((await ledger.getSummary("team_a")).pendingHoldCount).toBe(1);
    await capturingBuffer.flush();
    expect(events[0]?.costStatus).toBe("pending");

    // 4. Post-commit idleTimeoutMs stall: NO provider switch, NO [DONE], durable pending_hold!
    const idleLedger = createMemoryBudgetLedger(clock, SAMPLE_PRICES);
    const idleEvents: TraceEventV2[] = [];
    const idleBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: {
        publish: (ev) => {
          idleEvents.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });
    const idleApp = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "ki",
            teamId: "ti",
            teamSlug: "idle",
            teamName: "Idle",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "gpt-test",
            allowedModels: [
              { provider: "openai", model: "gpt-test" },
              { provider: "groq", model: "llama-test" },
            ],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${idleStallPort}/v1`,
        }),
        groq: createGroqAdapter({
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${groqBackupPort}/v1`,
        }),
      },
      traceBuffer: idleBuffer,
      budgetLedger: idleLedger,
      firstEventTimeoutMs: 500,
      idleTimeoutMs: 120,
      requestTimeoutMs: 3000,
    });
    await idleApp.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => idleApp.close());

    const idleRes = await fetch(
      `http://127.0.0.1:${(idleApp.server.address() as AddressInfo).port}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer vy_idle_key",
        },
        body: JSON.stringify({
          model: "auto",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    );
    const idleText = await idleRes.text();
    expect(idleText).toContain('"started"');
    expect(idleText).not.toContain("backup");
    expect(idleText).not.toContain("[DONE]");
    expect(groqHits).toBe(0);
    await idleBuffer.flush();
    expect(idleEvents[0]?.gatewayStatus).toBe("interrupted");
    expect(idleEvents[0]?.errorCode).toBe("stream_idle_timeout");
    expect((await idleLedger.getSummary("ti")).pendingHoldCount).toBe(1);

    // 5. Budget ledger storage failure fails closed with 503
    const failLedgerApp = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "kf",
            teamId: "tf",
            teamSlug: "fail",
            teamName: "Fail",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "gpt-test",
            budgetMicroInr: 1000,
            allowedModels: [{ provider: "openai", model: "gpt-test" }],
          }),
      },
      adapters: {
        openai: createOpenAiAdapter({
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${missingUsagePort}/v1`,
        }),
      },
      traceBuffer,
      budgetLedger: {
        getPriceRevision: () => Promise.resolve(SAMPLE_PRICES[0] ?? null),
        reserve: () => Promise.reject(new Error("postgres_down")),
        settleAttempt: () => Promise.reject(new Error("postgres_down")),
        finalizeReservation: () => Promise.resolve(),
        reconcilePendingAttempt: () => Promise.reject(new Error("postgres_down")),
        listPendingHolds: () => Promise.reject(new Error("postgres_down")),
        getSummary: () => Promise.reject(new Error("postgres_down")),
      },
    });
    const ledgerDown = await failLedgerApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_any_valid_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(ledgerDown.statusCode).toBe(503);
    expect(ledgerDown.json<{ error: { code: string } }>().error.code).toBe(
      "budget_ledger_unavailable",
    );
    await failLedgerApp.close();
  });
});
