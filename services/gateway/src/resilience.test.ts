import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TraceEventV2 } from "@veyra/contracts";
import {
  createGroqAdapter,
  createOpenAiAdapter,
} from "@veyra/provider-adapters";
import {
  buildBreakerKey,
  createMemoryCircuitBreaker,
} from "./breaker.js";
import type { Clock } from "./clock.js";
import { planRoute } from "./routePlanner.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

function createFakeClock(startMs = 1_700_000_000_000): Clock & {
  advance: (ms: number) => void;
} {
  let current = startMs;
  return {
    now: () => current,
    random: () => 0.5,
    sleep: (ms) => {
      current += ms;
      return Promise.resolve();
    },
    advance: (ms) => {
      current += ms;
    },
  };
}

describe("03A pure route planner", () => {
  const candidates = [
    {
      provider: "openai" as const,
      model: "gpt-primary",
      priority: 0,
      capabilities: { tools: true, stream: true },
      configuredCostMicroInrPer1k: 2000,
      recentHealthyTtftMs: 420,
      approvedQualityScore: 0.91,
    },
    {
      provider: "groq" as const,
      model: "llama-fast",
      priority: 1,
      capabilities: { tools: true, stream: true },
      configuredCostMicroInrPer1k: 500,
      recentHealthyTtftMs: 140,
      approvedQualityScore: 0.84,
    },
  ];
  const configured = new Set<"openai" | "groq">(["openai", "groq"]);

  it("ranks cheapest, fastest and best_quality distinctly when evidence exists", () => {
    expect(
      planRoute({
        requestedModel: "auto",
        policy: "cheapest",
        candidates,
        configuredProviders: configured,
        requiresTools: false,
        requiresStream: false,
      }).selected[0]?.provider,
    ).toBe("groq");

    expect(
      planRoute({
        requestedModel: "auto",
        policy: "fastest",
        candidates,
        configuredProviders: configured,
        requiresTools: false,
        requiresStream: false,
      }).selected[0]?.provider,
    ).toBe("groq");

    expect(
      planRoute({
        requestedModel: "auto",
        policy: "best_quality",
        candidates,
        configuredProviders: configured,
        requiresTools: false,
        requiresStream: false,
      }).selected[0]?.provider,
    ).toBe("openai");
  });

  it("falls back to configured priority on cold start / missing evidence and excludes incompatible tools", () => {
    const cold = planRoute({
      requestedModel: "unknown-model",
      policy: "cheapest",
      candidates: [
        { provider: "openai", model: "m1", priority: 0 },
        { provider: "groq", model: "m2", priority: 1 },
      ],
      configuredProviders: configured,
      requiresTools: false,
      requiresStream: false,
    });
    expect(cold.selected[0]?.model).toBe("m1");
    expect(cold.reason).toContain("insufficient cheapest evidence");

    const noTools = planRoute({
      requestedModel: "auto",
      policy: "fastest",
      candidates: [
        {
          provider: "openai",
          model: "no-tools",
          priority: 0,
          capabilities: { tools: false, stream: true },
        },
        {
          provider: "groq",
          model: "with-tools",
          priority: 1,
          capabilities: { tools: true, stream: true },
        },
      ],
      configuredProviders: configured,
      requiresTools: true,
      requiresStream: false,
    });
    expect(noTools.selected.map((c) => c.model)).toEqual(["with-tools"]);
    expect(noTools.excluded[0]?.reason).toBe("missing_tool_support");

    const none = planRoute({
      requestedModel: "auto",
      policy: "default",
      candidates: [
        {
          provider: "openai",
          model: "no-tools",
          priority: 0,
          capabilities: { tools: false },
        },
      ],
      configuredProviders: configured,
      requiresTools: true,
      requiresStream: false,
    });
    expect(none.selected).toHaveLength(0);
  });
});

describe("03A circuit breaker state transitions", () => {
  it("opens after 5 failures for 30 s, allows a single leased half-open probe, ignores stale epochs, and recovers", async () => {
    const clock = createFakeClock();
    const breaker = createMemoryCircuitBreaker(clock);
    const key = buildBreakerKey("openai", "gpt-4o-mini", "pool-a");

    for (let i = 0; i < 5; i += 1) {
      const acq = await breaker.acquire(key);
      expect(acq.allowed).toBe(true);
      await breaker.recordTransientFailure(key, {
        epoch: acq.epoch,
        probeLeaseToken: acq.probeLeaseToken,
      });
    }
    expect((await breaker.snapshot(key)).state).toBe("open");

    // Blocked during cooldown
    expect((await breaker.acquire(key)).allowed).toBe(false);

    // Advance 30 s -> ONE half-open probe allowed; concurrent second caller blocked
    clock.advance(30_000);
    const probe1 = await breaker.acquire(key);
    const probe2 = await breaker.acquire(key);
    expect(probe1.allowed).toBe(true);
    expect(probe1.state).toBe("half_open");
    expect(probe2.allowed).toBe(false);

    // Stale completion from earlier epoch must NOT close breaker
    await breaker.recordSuccess(key, { epoch: 1, probeLeaseToken: null });
    expect((await breaker.snapshot(key)).state).toBe("half_open");

    // Failed probe reopens for another 30 s
    await breaker.recordTransientFailure(key, {
      epoch: probe1.epoch,
      probeLeaseToken: probe1.probeLeaseToken,
    });
    expect((await breaker.snapshot(key)).state).toBe("open");

    // Advance 30 s -> successful probe closes breaker
    clock.advance(30_000);
    const recoveryProbe = await breaker.acquire(key);
    expect(recoveryProbe.allowed).toBe(true);
    await breaker.recordSuccess(key, {
      epoch: recoveryProbe.epoch,
      probeLeaseToken: recoveryProbe.probeLeaseToken,
    });
    expect((await breaker.snapshot(key)).state).toBe("closed");
    expect((await breaker.snapshot(key)).consecutiveFailures).toBe(0);
  });
});

describe("03A gateway chaos, pre-commit SSE fallback, Retry-After, and interruption", () => {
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
        closers.push(
          () => new Promise<void>((r) => srv.close(() => r())),
        );
        resolve((srv.address() as AddressInfo).port);
      });
    });

  const identity = {
    keyId: "k1",
    teamId: "t1",
    teamSlug: "support",
    teamName: "Support",
    environment: "local",
    defaultProvider: "openai" as const,
    defaultModel: "m-openai",
    allowedModels: [
      { provider: "openai" as const, model: "m-openai" },
      { provider: "groq" as const, model: "m-groq" },
    ],
  };

  it("enforces TOMATO_EVAL_ENABLED gate, isolates chaos from breaker, and skips upstream", async () => {
    let openAiHits = 0;
    const openAiPort = await listen((req, res) => {
      openAiHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "openai ok" }, finish_reason: "stop" }],
        }),
      );
    });
    const groqPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "groq backup" }, finish_reason: "stop" }],
        }),
      );
    });

    const events: TraceEventV2[] = [];
    const clock = createFakeClock();
    const breaker = createMemoryCircuitBreaker(clock);
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 32,
      publisher: {
        publish: (ev) => {
          events.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });

    // Disabled by default
    const disabledApp = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(identity) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${openAiPort}/v1` }),
      },
      traceBuffer,
      evalEnabled: false,
    });
    expect((await disabledApp.inject({ method: "GET", url: "/api/eval/providers" })).statusCode).toBe(404);
    await disabledApp.close();

    // Enabled explicitly
    const app = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(identity) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${openAiPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${groqPort}/v1` }),
      },
      traceBuffer,
      circuitBreaker: breaker,
      clock,
      evalEnabled: true,
    });
    closers.push(() => app.close());

    const providersRes = await app.inject({ method: "GET", url: "/api/eval/providers" });
    expect(providersRes.statusCode).toBe(200);
    expect(providersRes.json<{ providers: string[] }>().providers).toEqual([
      "openai",
      "groq",
    ]);

    const chaosRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: "Bearer vy_valid_key",
        "x-tomato-chaos": "fail-provider=openai",
      },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(chaosRes.statusCode).toBe(200);
    expect(openAiHits).toBe(0);
    expect((await breaker.snapshot(buildBreakerKey("openai", "m-openai", "default"))).consecutiveFailures).toBe(0);

    // Normal request still hits OpenAI
    const normalRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_valid_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(normalRes.statusCode).toBe(200);
    expect(openAiHits).toBe(1);

    await traceBuffer.flush();
    expect(events[0]?.usedFallback).toBe(true);
    expect(events[0]?.attempts[0]?.synthetic).toBe(true);
    expect(events[0]?.finalProvider).toBe("groq");
  });

  it("falls back before committing HTTP 200 on pre-commit stream failure after heartbeat, and skips retry on 429 Retry-After", async () => {
    let openAiHits = 0;
    const openAiPort = await listen((req, res) => {
      openAiHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keep-alive\n\n");
      res.end(); // EOF before any forwardable chunk
    });
    const groqPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"recovered"}}]}\n\n');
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
    const app = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(identity) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${openAiPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${groqPort}/v1` }),
      },
      traceBuffer,
      clock: createFakeClock(),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());

    const gwPort = (app.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer vy_valid_key",
      },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('"recovered"');
    expect((body.match(/data: \[DONE\]/g) ?? []).length).toBe(1);
    // Max 1 retry per deployment (2 OpenAI attempts) + reserved fallback slot (1 Groq attempt) = 3 total!
    expect(openAiHits).toBe(2);

    await traceBuffer.flush();
    expect(events[0]?.usedFallback).toBe(true);
    expect(events[0]?.attempts).toHaveLength(3);
    expect(events[0]?.attempts.map((a) => `${a.ordinal}:${a.provider}`)).toEqual([
      "1:openai",
      "2:openai",
      "3:groq",
    ]);

    // 429 Retry-After with healthy backup skips waiting/retrying primary
    let retryAfterHits = 0;
    const rateLimitedPort = await listen((req, res) => {
      retryAfterHits += 1;
      req.resume();
      res.writeHead(429, { "retry-after": "60", "content-type": "application/json" });
      res.end('{"error":{"message":"slow down"}}');
    });
    const groqJsonPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "groq recovered" }, finish_reason: "stop" }],
        }),
      );
    });
    const app2 = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(identity) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${rateLimitedPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${groqJsonPort}/v1` }),
      },
      traceBuffer,
      clock: createFakeClock(),
    });
    const rlRes = await app2.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_valid_key" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(rlRes.statusCode).toBe(200);
    expect(retryAfterHits).toBe(1);
    await app2.close();
  });

  it("does NOT splice second provider or emit [DONE] after post-commit stream truncation", async () => {
    let groqHits = 0;
    const openAiPort = await listen((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
      res.end(); // Truncated: no finish_reason, no [DONE]
    });
    const groqPort = await listen((req, res) => {
      groqHits += 1;
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"should-not-appear"}}]}\n\ndata: [DONE]\n\n');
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
    const app = buildGatewayServer({
      authenticator: { authenticate: () => Promise.resolve(identity) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${openAiPort}/v1` }),
        groq: createGroqAdapter({ apiKey: "k", baseUrl: `http://127.0.0.1:${groqPort}/v1` }),
      },
      traceBuffer,
      clock: createFakeClock(),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());

    const gwPort = (app.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer vy_valid_key",
      },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const text = await res.text();
    expect(text).toContain('"partial"');
    expect(text).not.toContain("should-not-appear");
    expect(text).not.toContain("[DONE]");
    expect(groqHits).toBe(0);

    await traceBuffer.flush();
    expect(events[0]?.gatewayStatus).toBe("interrupted");
    expect(events[0]?.errorCode).toBe("stream_truncated");
  });
});
