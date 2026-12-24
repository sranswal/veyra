import { describe, expect, it } from "vitest";
import { createMemoryTraceStore } from "@veyra/db";
import {
  buildControlPlaneServer,
  createLoopbackDevSessionResolver,
} from "./server.js";

describe("control-plane tenant isolation and dev auth", () => {
  it("returns 404 when Team B requests Team A's trace and ignores browser-supplied team headers", async () => {
    const store = createMemoryTraceStore();
    await store.upsertTraceEvent({
      schemaVersion: 1,
      eventId: "evt_team_a",
      requestId: "req_team_a",
      teamId: "team_a",
      teamSlug: "support",
      route: "/v1/chat/completions",
      environment: "local",
      requestedModel: "auto",
      routingPolicy: "default_team_route",
      startedAtIso: "2026-06-12T08:42:09Z",
      finishedAtIso: "2026-06-12T08:42:10Z",
      totalDurationMs: 500,
      gatewayStatus: "delivered",
      finishReason: "stop",
      errorCode: null,
      streamed: false,
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20,
      costMicroInr: null,
      usagePending: true,
      attempt: {
        attemptId: "att_a",
        provider: "openai",
        model: "gpt-4o-mini",
        statusCode: 200,
        durationMs: 495,
        timeToFirstTokenMs: null,
        outcome: "ok",
        errorCode: null,
      },
    });

    const app = buildControlPlaneServer({
      store,
      sessionResolver: createLoopbackDevSessionResolver({
        enabled: true,
        isProduction: false,
        defaultSlug: "payments",
        lookupTeamBySlug: (slug) =>
          Promise.resolve(
            slug === "payments"
              ? {
                  id: "team_b",
                  slug: "payments",
                  name: "Payments",
                  environment: "local",
                }
              : {
                  id: "team_a",
                  slug: "support",
                  name: "Support",
                  environment: "local",
                },
          ),
      }),
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/requests/req_team_a?team=support",
      headers: { "x-team-id": "team_a", "x-team-slug": "support" },
      remoteAddress: "127.0.0.1",
    });
    expect(res.statusCode).toBe(404);

    const activityRes = await app.inject({
      method: "GET",
      url: "/api/activity?team=support",
      headers: { "x-team-id": "team_a" },
      remoteAddress: "127.0.0.1",
    });
    expect(activityRes.statusCode).toBe(403);

    const ownActivityRes = await app.inject({
      method: "GET",
      url: "/api/activity",
      headers: { "x-team-id": "team_a" },
      remoteAddress: "127.0.0.1",
    });
    expect(ownActivityRes.statusCode).toBe(200);
    const body = ownActivityRes.json<{ teamLabel: string; requests: unknown[] }>();
    expect(body.teamLabel).toBe("Payments");
    expect(body.requests).toHaveLength(0);

    await app.close();
  });

  it("disables loopback dev auth in production and rejects non-loopback callers", async () => {
    const store = createMemoryTraceStore();
    const prodApp = buildControlPlaneServer({
      store,
      sessionResolver: createLoopbackDevSessionResolver({
        enabled: true,
        isProduction: true,
        defaultSlug: "support",
        lookupTeamBySlug: () =>
          Promise.resolve({
            id: "team_a",
            slug: "support",
            name: "Support",
            environment: "local",
          }),
      }),
    });

    const prodRes = await prodApp.inject({
      method: "GET",
      url: "/api/activity",
      remoteAddress: "127.0.0.1",
    });
    expect(prodRes.statusCode).toBe(401);
    await prodApp.close();

    const devApp = buildControlPlaneServer({
      store,
      sessionResolver: createLoopbackDevSessionResolver({
        enabled: true,
        isProduction: false,
        defaultSlug: "support",
        lookupTeamBySlug: () =>
          Promise.resolve({
            id: "team_a",
            slug: "support",
            name: "Support",
            environment: "local",
          }),
      }),
    });

    const externalRes = await devApp.inject({
      method: "GET",
      url: "/api/activity",
      remoteAddress: "198.51.100.10",
    });
    expect(externalRes.statusCode).toBe(401);
    await devApp.close();
  });
});
