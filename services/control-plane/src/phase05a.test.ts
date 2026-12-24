import { describe, expect, it } from "vitest";
import { createMemoryRoutingStudioStore, createMemoryTraceStore } from "@veyra/db";
import { createControlPlaneRuntime } from "./runtime.js";

describe("05A startup composition and routeKey activity isolation", () => {
  it("wires routingStudioStore into createControlPlaneRuntime and keeps chaos disabled", async () => {
    const traceStore = createMemoryTraceStore();
    await traceStore.upsertTraceEvent({
      schemaVersion: 2,
      eventId: "e_def",
      requestId: "r_def",
      teamId: "t1",
      teamSlug: "support",
      route: "/v1/chat/completions",
      routeKey: "default",
      routeVersion: 1,
      environment: "local",
      requestedModel: "auto",
      routingPolicy: "default",
      routingReason: null,
      startedAtIso: "2026-12-24T10:00:00Z",
      finishedAtIso: "2026-12-24T10:00:01Z",
      totalDurationMs: 250,
      gatewayStatus: "delivered",
      finishReason: "stop",
      errorCode: null,
      streamed: false,
      usedFallback: false,
      finalProvider: "openai",
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: 10,
      completionTokens: 10,
      totalTokens: 20,
      costMicroInr: 50,
      usagePending: false,
      attempts: [],
    });
    await traceStore.upsertTraceEvent({
      schemaVersion: 2,
      eventId: "e_ref",
      requestId: "r_ref",
      teamId: "t1",
      teamSlug: "support",
      route: "/v1/chat/completions",
      routeKey: "refunds",
      routeVersion: 2,
      environment: "local",
      requestedModel: "auto",
      routingPolicy: "cheapest",
      routingReason: null,
      startedAtIso: "2026-12-24T10:00:30Z",
      finishedAtIso: "2026-12-24T10:00:31Z",
      totalDurationMs: 200,
      gatewayStatus: "error",
      finishReason: null,
      errorCode: "blocked_topic_policy",
      policyDecision: "blocked_topic",
      streamed: false,
      usedFallback: false,
      finalProvider: null,
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      costMicroInr: 0,
      usagePending: false,
      attempts: [],
    });
    await traceStore.upsertTraceEvent({
      schemaVersion: 2,
      eventId: "e_leg",
      requestId: "r_leg",
      teamId: "t1",
      teamSlug: "support",
      route: "/v1/chat/completions",
      environment: "local",
      requestedModel: "auto",
      routingPolicy: "default",
      routingReason: null,
      startedAtIso: "2026-12-24T10:01:00Z",
      finishedAtIso: "2026-12-24T10:01:01Z",
      totalDurationMs: 300,
      gatewayStatus: "delivered",
      finishReason: "stop",
      errorCode: null,
      streamed: false,
      usedFallback: false,
      finalProvider: "openai",
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: 10,
      completionTokens: 10,
      totalTokens: 20,
      costMicroInr: 50,
      usagePending: false,
      attempts: [],
    });

    const routingStudioStore = createMemoryRoutingStudioStore({
      initialRoutes: [
        {
          teamId: "t1",
          teamSlug: "support",
          teamName: "Support",
          environment: "local",
          routeKey: "refunds",
          policy: "cheapest",
          deployments: [
            { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0 },
          ],
        },
      ],
    });

    const fakePool = {
      query: (sql: string) => {
        if (sql.includes("FROM teams WHERE slug")) {
          return Promise.resolve({
            rows: [{ id: "t1", slug: "support", name: "Support", environment: "local" }],
          });
        }
        if (sql.includes("FROM teams ORDER BY")) {
          return Promise.resolve({
            rows: [{ id: "t1", slug: "support", name: "Support", environment: "local" }],
          });
        }
        return Promise.resolve({ rows: [] });
      },
      connect: () => {
        throw new Error("Unexpected pool.connect");
      },
    };

    const app = createControlPlaneRuntime({
      pool: fakePool,
      isProduction: false,
      devAuthEnabled: true,
      devTeamSlug: "support",
      configuredProviders: ["openai"],
      stores: { store: traceStore, routingStudioStore },
    });

    // /api/routes returns 200 (NO longer 503!)
    const routesRes = await app.inject({
      method: "GET",
      url: "/api/routes",
      remoteAddress: "127.0.0.1",
    });
    expect(routesRes.statusCode).toBe(200);
    expect(routesRes.json<{ routes: Array<{ routeKey: string }> }>().routes.map((r) => r.routeKey)).toEqual(["refunds"]);

    // Chaos strictly disabled on normal runtime (404)
    const chaosRes = await app.inject({
      method: "POST",
      url: "/api/routes/support/refunds/chaos/run",
      remoteAddress: "127.0.0.1",
      payload: { scenario: "primary_unavailable" },
    });
    expect(chaosRes.statusCode).toBe(404);

    // routeKey separates overlapping routes and isolates legacy unknown traces!
    const refundsAct = await app.inject({
      method: "GET",
      url: "/api/activity?routeKey=refunds",
      remoteAddress: "127.0.0.1",
    });
    expect(refundsAct.json<{ requests: Array<{ id: string }> }>().requests.map((r) => r.id)).toEqual(["r_ref"]);

    const unknownAct = await app.inject({
      method: "GET",
      url: "/api/activity?routeKey=unknown",
      remoteAddress: "127.0.0.1",
    });
    expect(unknownAct.json<{ requests: Array<{ id: string }> }>().requests.map((r) => r.id)).toEqual(["r_leg"]);

    await app.close();
  });
});
