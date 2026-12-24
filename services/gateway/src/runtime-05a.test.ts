import { describe, expect, it } from "vitest";
import { createMemoryRoutingStudioStore } from "@veyra/db";
import type { ProviderAdapter } from "@veyra/provider-adapters";
import { createMemoryBudgetLedger } from "./accounting.js";
import { createMemoryCircuitBreaker } from "./breaker.js";
import { systemClock } from "./clock.js";
import { createMemoryRateLimiter } from "./rateLimiter.js";
import { createGatewayRuntime } from "./runtime.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

function fakeOkAdapter(provider: "openai" | "groq", hits: string[]): ProviderAdapter {
  return {
    provider,
    chatCompletions: (req) => {
      hits.push(`${provider}:${req.model}`);
      return Promise.resolve({
        ok: true,
        mode: "json",
        provider,
        model: req.model,
        statusCode: 200,
        body: {
          id: `c_${provider}`,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `ok:${provider}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        },
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        finishReason: "stop",
        durationMs: 10,
      });
    },
  };
}

describe("05A gateway runtime named-route hardening", () => {
  it("routes named X-Tomato-Route via createGatewayRuntime and returns 404 on unknown/cross-team routes with 0 hits", async () => {
    const hits: string[] = [];
    const routingStudioStore = createMemoryRoutingStudioStore({
      initialRoutes: [
        {
          teamId: "t1",
          teamSlug: "support",
          teamName: "Support",
          environment: "local",
          routeKey: "refunds",
          policy: "default",
          deployments: [
            { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 0 },
          ],
        },
        {
          teamId: "t2",
          teamSlug: "search",
          teamName: "Search",
          environment: "local",
          routeKey: "secret-search",
          policy: "default",
          deployments: [
            { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0 },
          ],
        },
      ],
    });

    const app = createGatewayRuntime({
      pool: {
        query: () => Promise.resolve({ rows: [] }),
        connect: () => {
          throw new Error("unused");
        },
      },
      pepper: "0123456789abcdef0123456789abcdef",
      adapters: {
        openai: fakeOkAdapter("openai", hits),
        groq: fakeOkAdapter("groq", hits),
      },
      traceBuffer: new NonBlockingTraceBuffer({
        capacity: 16,
        publisher: { publish: () => Promise.resolve() },
      }),
      evalEnabled: false,
      allowedModels: [],
      maxBodyBytes: 64_000,
      requestTimeoutMs: 5000,
      firstEventTimeoutMs: 1000,
      idleTimeoutMs: 1000,
      overrides: {
        authenticator: {
          authenticate: (tok) =>
            tok === "vk_test_t1_key_012345"
              ? Promise.resolve({
                  keyId: "key1",
                  teamId: "t1",
                  teamSlug: "support",
                  teamName: "Support",
                  environment: "local",
                  defaultProvider: "openai",
                  defaultModel: "gpt-4o-sim",
                  allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
                })
              : Promise.resolve(null),
        },
        circuitBreaker: createMemoryCircuitBreaker(systemClock),
        rateLimiter: createMemoryRateLimiter(systemClock),
        budgetLedger: createMemoryBudgetLedger(systemClock, []),
        routingStudioStore,
      },
    });

    // Named route belonging to t1 works and uses t1's groq snapshot!
    const okRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_test_t1_key_012345", "x-tomato-route": "refunds" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.headers["x-veyra-route-key"]).toBe("refunds");
    expect(okRes.headers["x-veyra-route-version"]).toBe("1");
    expect(hits).toEqual(["groq:llama-fast-sim"]);

    // Cross-team named route -> 404 with ZERO upstream hits!
    hits.length = 0;
    const crossRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_test_t1_key_012345", "x-tomato-route": "secret-search" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(crossRes.statusCode).toBe(404);
    expect(hits).toEqual([]);

    await app.close();
  });

  it("returns sanitized 503 when explicit named route lacks a resolver or storage throws", async () => {
    const hits: string[] = [];
    const appNoResolver = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "k1",
            teamId: "t1",
            teamSlug: "support",
            teamName: "Support",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "gpt-4o-sim",
            allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
          }),
      },
      adapters: { openai: fakeOkAdapter("openai", hits) },
      traceBuffer: new NonBlockingTraceBuffer({
        capacity: 16,
        publisher: { publish: () => Promise.resolve() },
      }),
    });

    const missingRes = await appNoResolver.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_test_t1_key_012345", "x-tomato-route": "refunds" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(missingRes.statusCode).toBe(503);
    expect(hits).toEqual([]);
    await appNoResolver.close();

    const appBroken = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "k1",
            teamId: "t1",
            teamSlug: "support",
            teamName: "Support",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "gpt-4o-sim",
            allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
          }),
      },
      adapters: { openai: fakeOkAdapter("openai", hits) },
      routeSnapshotProvider: () => Promise.reject(new Error("db connection lost")),
      traceBuffer: new NonBlockingTraceBuffer({
        capacity: 16,
        publisher: { publish: () => Promise.resolve() },
      }),
    });
    const brokenRes = await appBroken.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_test_t1_key_012345", "x-tomato-route": "refunds" },
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(brokenRes.statusCode).toBe(503);
    expect(brokenRes.body).not.toContain("db connection lost");
    expect(hits).toEqual([]);
    await appBroken.close();
  });
});
