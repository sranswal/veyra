import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { OverviewResponse, TraceEventV2 } from "@veyra/contracts";
import {
  createMemoryOverviewStore,
  createMemoryTraceStore,
  type TeamRecord,
} from "@veyra/db";
import { createMemorySessionStore, SESSION_COOKIE_NAME } from "./auth.js";
import { buildControlPlaneServer } from "./server.js";

const TEAMS: TeamRecord[] = [
  { id: "team_sup", slug: "support", name: "Support", environment: "sandbox" },
  { id: "team_srch", slug: "search", name: "Search", environment: "sandbox" },
];

function extractCookieValue(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) return "";
  const first = raw.split(";")[0] ?? "";
  return first;
}

describe("04A control-plane workspace auth, RBAC, GitHub OAuth, and overview aggregation", () => {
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

  it("completes GitHub OAuth against a fake identity service, treats unknown identities as unassigned (403), and revokes session on logout", async () => {
    const ghPort = await listen((req, res) => {
      req.resume();
      if (req.url === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "fake_gh_token_1" }));
        return;
      }
      if (req.url === "/user") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 99999, login: "newcomer", name: "New Comer" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const sessionStore = createMemorySessionStore({
      environment: "Local",
      isSimulated: false,
      users: [],
    });
    const traceStore = createMemoryTraceStore();
    const overviewStore = createMemoryOverviewStore(() => ({ teams: TEAMS, events: [] }));

    const app = buildControlPlaneServer({
      store: traceStore,
      overviewStore,
      sessionStore,
      listAllTeams: () => Promise.resolve(TEAMS),
      githubOAuth: {
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://127.0.0.1:3002/api/auth/github/callback",
        authorizeUrl: `http://127.0.0.1:${ghPort}/authorize`,
        tokenUrl: `http://127.0.0.1:${ghPort}/token`,
        userUrl: `http://127.0.0.1:${ghPort}/user`,
      },
    });
    closers.push(() => app.close());

    const startRes = await app.inject({ method: "GET", url: "/api/auth/github/start?redirect=/overview" });
    expect(startRes.statusCode).toBe(302);
    const location = startRes.headers.location ?? "";
    const state = new URL(location).searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(10);

    // Bad state must be rejected.
    const badCb = await app.inject({
      method: "GET",
      url: "/api/auth/github/callback?code=abc&state=forged",
    });
    expect(badCb.statusCode).toBe(400);

    // Valid callback creates an UNASSIGNED session for unknown identity.
    const cbRes = await app.inject({
      method: "GET",
      url: `/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
    });
    expect(cbRes.statusCode).toBe(302);
    const cookie = extractCookieValue(cbRes.headers["set-cookie"]);
    expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);

    const meRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json<{ role: string }>().role).toBe("unassigned");

    const ovRes = await app.inject({
      method: "GET",
      url: "/api/overview",
      headers: { cookie },
    });
    expect(ovRes.statusCode).toBe(403);

    // Logout revokes session server-side.
    const outRes = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie },
    });
    expect(outRes.statusCode).toBe(200);

    const afterOut = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie },
    });
    expect(afterOut.statusCode).toBe(401);
  });

  it("enforces aggregate-only denial on traces, keeps ledger spend authoritative with dropped traces, and detects unobserved buckets", async () => {
    const events: TraceEventV2[] = [
      {
        schemaVersion: 2,
        eventId: "e1",
        requestId: "r1",
        teamId: "team_sup",
        teamSlug: "support",
        route: "/v1/chat/completions",
        environment: "sandbox",
        requestedModel: "auto",
        routingPolicy: "default",
        routingReason: null,
        startedAtIso: "2026-12-24T05:10:00.000Z",
        finishedAtIso: "2026-12-24T05:10:01.000Z",
        totalDurationMs: 1000,
        gatewayStatus: "delivered",
        finishReason: "stop",
        errorCode: null,
        streamed: true,
        usedFallback: true,
        finalProvider: "groq",
        cacheDecision: "bypassed_disabled",
        cacheEligible: false,
        redactionCounts: {},
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        costMicroInr: 100,
        usagePending: false,
        costStatus: "settled",
        attempts: [],
      },
      {
        schemaVersion: 2,
        eventId: "e2",
        requestId: "r2",
        teamId: "team_sup",
        teamSlug: "support",
        route: "/v1/chat/completions",
        environment: "sandbox",
        requestedModel: "auto",
        routingPolicy: "default",
        routingReason: null,
        startedAtIso: "2026-12-24T05:20:00.000Z",
        finishedAtIso: "2026-12-24T05:20:02.000Z",
        totalDurationMs: 2000,
        gatewayStatus: "error",
        finishReason: null,
        errorCode: "blocked_topic_policy",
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
        costStatus: "confirmed_zero",
        policyDecision: "blocked_topic",
        policyCode: "blocked_topic_policy",
        attempts: [],
      },
    ];

    const traceStore = createMemoryTraceStore();
    for (const ev of events) await traceStore.upsertTraceEvent(ev);

    const overviewStore = createMemoryOverviewStore(() => ({
      teams: TEAMS,
      events,
      // Independent ledger spend includes a dropped trace's cost (4800 micro-INR)!
      ledgerUsage: [
        {
          teamId: "team_sup",
          attemptId: "a1",
          occurredAtIso: "2026-12-24T05:10:00.000Z",
          status: "settled",
          costMicroInr: 4_800_000,
        },
        {
          teamId: "team_sup",
          attemptId: "a_unpriced",
          occurredAtIso: "2026-12-24T05:15:00.000Z",
          status: "unpriced",
          costMicroInr: null,
        },
      ],
      pendingHolds: [
        { teamId: "team_sup", createdAtIso: "2026-12-24T05:25:00.000Z" },
      ],
      droppedEventCount: 2,
      unobservedRanges: [
        { fromIso: "2026-12-24T05:30:00.000Z", toIso: "2026-12-24T05:40:00.000Z" },
      ],
    }));

    const sessionStore = createMemorySessionStore({
      environment: "Sandbox",
      isSimulated: true,
    });

    const app = buildControlPlaneServer({
      store: traceStore,
      overviewStore,
      sessionStore,
      listAllTeams: () => Promise.resolve(TEAMS),
      simulationAuthEnabled: true,
      isSimulated: true,
      environmentLabel: "Sandbox",
      simulationPersonas: [
        {
          id: "agg",
          label: "Finance Viewer",
          description: "Aggregate only",
          user: {
            userId: "u_agg",
            login: "finance",
            displayName: "Finance Viewer",
            globalRole: "aggregate_viewer",
            memberships: [],
          },
        },
      ],
    });
    closers.push(() => app.close());

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/session/select",
      remoteAddress: "127.0.0.1",
      payload: { personaId: "agg" },
    });
    expect(loginRes.statusCode).toBe(200);
    const cookie = extractCookieValue(loginRes.headers["set-cookie"]);

    // Aggregate viewer CAN read overview, CANNOT read private activity or traces!
    const ovRes = await app.inject({
      method: "GET",
      url: "/api/overview?from=2026-12-24T05:00:00.000Z&to=2026-12-24T06:00:00.000Z&buckets=6",
      headers: { cookie },
    });
    expect(ovRes.statusCode).toBe(200);
    const ov = ovRes.json<OverviewResponse>();
    expect(ov.totalRequests).toBe(2);
    expect(ov.recoveredFallback).toBe(1);
    expect(ov.failedInterrupted).toBe(1);
    expect(ov.blockedCount).toBe(1);
    expect(ov.settledMicroInr).toBe(4_800_000);
    expect(ov.pendingHoldCount).toBe(1);
    expect(ov.unpricedAttemptCount).toBe(1);
    expect(ov.hasCoverageGap).toBe(true);
    expect(ov.droppedEventCount).toBe(2);
    expect(ov.buckets.some((b) => !b.observed)).toBe(true);
    expect(ov.teams[0]?.canOpenTraces).toBe(false);

    // Inverted interval rejected with 400.
    const badInterval = await app.inject({
      method: "GET",
      url: "/api/overview?from=2026-12-24T06:00:00.000Z&to=2026-12-24T05:00:00.000Z",
      headers: { cookie },
    });
    expect(badInterval.statusCode).toBe(400);

    // Private trace and activity reads MUST return 403 for aggregate viewer!
    expect(
      (await app.inject({ method: "GET", url: "/api/activity", headers: { cookie } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/requests/r1", headers: { cookie } })).statusCode,
    ).toBe(403);

    // Simulation persona endpoint MUST be 404 in production!
    const prodApp = buildControlPlaneServer({
      store: traceStore,
      sessionStore,
      simulationAuthEnabled: true,
      isProduction: true,
    });
    expect(
      (await prodApp.inject({ method: "GET", url: "/api/auth/simulation/personas" })).statusCode,
    ).toBe(404);
    await prodApp.close();
  });
});
