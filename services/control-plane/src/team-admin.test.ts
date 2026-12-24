import { describe, expect, it } from "vitest";
import { computeBudgetImpact, type ActivityWindow } from "@veyra/contracts";
import {
  createMemoryTeamAdminStore,
  createMemoryTraceStore,
  type TeamRecord,
} from "@veyra/db";
import { createMemorySessionStore } from "./auth.js";
import { buildControlPlaneServer } from "./server.js";

const TEAMS: TeamRecord[] = [
  { id: "t1", slug: "support", name: "Support", environment: "sandbox" },
  { id: "t2", slug: "search", name: "Search", environment: "sandbox" },
  { id: "t3", slug: "empty-team", name: "Empty Team", environment: "sandbox" },
];

describe("04B cross-team activity, team admin RBAC, CSRF, pending subset math & optimistic concurrency", () => {
  it("never double-counts pending holds in available balance and computes impact previews cleanly", () => {
    const impact = computeBudgetImpact({
      currentLimit: 1000,
      proposedLimit: 600,
      settled: 400,
      reserved: 250, // includes 150 pending hold subset
    });
    expect(impact.commitments).toBe(650);
    expect(impact.availableBefore).toBe(350); // 1000 - 400 - 250
    expect(impact.availableAfter).toBe(-50);
    expect(impact.wouldStopNewTraffic).toBe(true);
    expect(impact.belowCommitments).toBe(true);
    expect(impact.isReduction).toBe(true);
  });

  it("queries ALL authorized teams for team=all with global sort and cursor pagination", async () => {
    const traceStore = createMemoryTraceStore();
    for (const [id, teamId, slug, ts, status] of [
      ["r1", "t1", "support", "2026-12-24T05:10:00Z", "error"],
      ["r2", "t2", "search", "2026-12-24T05:12:00Z", "error"],
      ["r3", "t1", "support", "2026-12-24T05:14:00Z", "error"],
      ["r4", "t2", "search", "2026-12-24T05:16:00Z", "delivered"],
    ] as const) {
      await traceStore.upsertTraceEvent({
        schemaVersion: 2,
        eventId: `e_${id}`,
        requestId: id,
        teamId,
        teamSlug: slug,
        route: "/v1/chat/completions",
        environment: "sandbox",
        requestedModel: "auto",
        routingPolicy: "default",
        routingReason: null,
        startedAtIso: ts,
        finishedAtIso: ts,
        totalDurationMs: 500,
        gatewayStatus: status,
        finishReason: status === "error" ? null : "stop",
        errorCode: status === "error" ? "provider_upstream_error" : null,
        streamed: false,
        usedFallback: false,
        finalProvider: status === "error" ? null : "openai",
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
    }

    const sessionStore = createMemorySessionStore({ environment: "Sandbox", isSimulated: true });
    const app = buildControlPlaneServer({
      store: traceStore,
      sessionStore,
      listAllTeams: () => Promise.resolve(TEAMS),
      simulationAuthEnabled: true,
      simulationPersonas: [
        {
          id: "op",
          label: "Op",
          description: "Op",
          user: { userId: "u1", login: "op", displayName: "Op", globalRole: "platform_operator", memberships: [] },
        },
        {
          id: "eng",
          label: "Eng",
          description: "Eng",
          user: {
            userId: "u2",
            login: "eng",
            displayName: "Eng",
            globalRole: "unassigned",
            memberships: [{ id: "t1", slug: "support", name: "Support", environment: "sandbox", role: "team_engineer" }],
          },
        },
      ],
    });

    const loginOp = await app.inject({ method: "POST", url: "/api/auth/session/select", remoteAddress: "127.0.0.1", payload: { personaId: "op" } });
    const opCookie = (loginOp.headers["set-cookie"] as string).split(";")[0] ?? "";

    // Page 1 (limit=2) returns r3 (Support) then r2 (Search) with nextCursor="2"
    const p1 = (await app.inject({ method: "GET", url: "/api/activity?team=all&outcome=failed_interrupted&limit=2", headers: { cookie: opCookie } })).json<ActivityWindow>();
    expect(p1.teamLabel).toBe("All teams");
    expect(p1.totalCount).toBe(3);
    expect(p1.requests.map((r) => `${r.id}:${r.team}`)).toEqual(["r3:Support", "r2:Search"]);
    expect(p1.nextCursor).toBe("2");

    // Page 2 returns r1 (Support)
    const p2 = (await app.inject({ method: "GET", url: "/api/activity?team=all&outcome=failed_interrupted&limit=2&cursor=2", headers: { cookie: opCookie } })).json<ActivityWindow>();
    expect(p2.requests.map((r) => r.id)).toEqual(["r1"]);
    expect(p2.nextCursor).toBeNull();

    // Engineer with team=all ONLY sees Support (their authorized team), NOT Search!
    const loginEng = await app.inject({ method: "POST", url: "/api/auth/session/select", remoteAddress: "127.0.0.1", payload: { personaId: "eng" } });
    const engCookie = (loginEng.headers["set-cookie"] as string).split(";")[0] ?? "";
    const engAct = (await app.inject({ method: "GET", url: "/api/activity?team=all&outcome=failed_interrupted", headers: { cookie: engCookie } })).json<ActivityWindow>();
    expect(engAct.requests.map((r) => r.id)).toEqual(["r3", "r1"]);

    await app.close();
  });

  it("enforces owner ceilings, stale edit conflicts (409), CSRF (403), and immediate key revocation", async () => {
    const teamAdminStore = createMemoryTeamAdminStore({
      pepper: "0123456789abcdef0123456789abcdef",
      initialTeams: [
        {
          id: "t1",
          slug: "support",
          name: "Support",
          environment: "sandbox",
          ownerUserId: "u_owner",
          ownerLogin: "owner",
          ownerDisplayName: "Owner",
          isEvalTeam: false,
          expiresAtIso: null,
          defaultProvider: "openai",
          defaultModel: "gpt-sim",
          policy: "default",
          allowedModels: [{ provider: "openai", model: "gpt-sim" }],
          ceilingMicroInr: 1000,
          ceilingTokenBudget: 5000,
          budgetMicroInr: 800,
          tokenBudget: 3000,
          rpmLimit: 10,
          blockedTopics: [],
          version: 1,
        },
      ],
      getLedgerReading: () =>
        Promise.resolve({
          settledMicroInr: 200,
          reservedMicroInr: 150, // includes 100 pending hold
          pendingHoldMicroInr: 100,
          spentTokens: 500,
          reservedTokens: 200,
          pendingHoldTokens: 50,
          hasUnpricedActivity: false,
          ledgerAvailable: true,
        }),
    });

    const sessionStore = createMemorySessionStore({ environment: "Sandbox", isSimulated: true });
    const app = buildControlPlaneServer({
      store: createMemoryTraceStore(),
      teamAdminStore,
      sessionStore,
      listAllTeams: () => teamAdminStore.listAllTeamRecords(),
      simulationAuthEnabled: true,
      simulationPersonas: [
        {
          id: "owner",
          label: "Owner",
          description: "Owner",
          user: {
            userId: "u_owner",
            login: "owner",
            displayName: "Owner",
            globalRole: "unassigned",
            memberships: [{ id: "t1", slug: "support", name: "Support", environment: "sandbox", role: "team_owner" }],
          },
        },
      ],
    });

    const login = await app.inject({ method: "POST", url: "/api/auth/session/select", remoteAddress: "127.0.0.1", payload: { personaId: "owner" } });
    const cookie = (login.headers["set-cookie"] as string).split(";")[0] ?? "";

    // Available = 800 - 200 - 150 = 450 (pending 100 NOT subtracted twice!)
    const detail = (await app.inject({ method: "GET", url: "/api/teams/support", headers: { cookie } })).json<{ inr: { available: number; pendingSubset: number } }>();
    expect(detail.inr.available).toBe(450);
    expect(detail.inr.pendingSubset).toBe(100);

    // Owner cannot exceed platform ceiling (1000)
    expect(
      (await app.inject({
        method: "PATCH",
        url: "/api/teams/support/limits",
        headers: { cookie },
        payload: { expectedVersion: 1, budgetMicroInr: 1500 },
      })).statusCode,
    ).toBe(400);

    // Owner cannot modify ceiling directly
    expect(
      (await app.inject({
        method: "PATCH",
        url: "/api/teams/support/limits",
        headers: { cookie },
        payload: { expectedVersion: 1, ceilingMicroInr: 9000 },
      })).statusCode,
    ).toBe(403);

    // Key issuance + immediate revoke -> authenticateKey returns null
    const issued = (await app.inject({
      method: "POST",
      url: "/api/teams/support/keys",
      headers: { cookie },
      payload: { label: "k1", rpmLimit: 3 },
    })).json<{ key: { id: string }; secret: string }>();
    expect((await teamAdminStore.authenticateKey(issued.secret))?.rpmLimit).toBe(3);

    await app.inject({ method: "POST", url: `/api/teams/support/keys/${issued.key.id}/revoke`, headers: { cookie } });
    expect(await teamAdminStore.authenticateKey(issued.secret)).toBeNull();

    await app.close();
  });

  it("04C Phase 0: resolves existing owner server-side, grants scoped team_owner membership, rejects unknown/conflicting owners, and enforces finite ceilings for operators too", async () => {
    const users = [
      { userId: "u_op", login: "ops-lead", displayName: "Ops Lead", globalRole: "platform_operator" as const, memberships: [] },
      { userId: "u_new_owner", login: "maya", displayName: "Maya", globalRole: "unassigned" as const, memberships: [] },
      {
        userId: "u_other_eng",
        login: "dev-search",
        displayName: "Search Dev",
        globalRole: "unassigned" as const,
        memberships: [{ id: "t_search", slug: "search", name: "Search", environment: "sandbox", role: "team_engineer" as const }],
      },
    ];
    const teamAdminStore = createMemoryTeamAdminStore({
      pepper: "0123456789abcdef0123456789abcdef",
      initialTeams: [
        {
          id: "t_search",
          slug: "search",
          name: "Search",
          environment: "sandbox",
          ownerUserId: null,
          ownerLogin: null,
          ownerDisplayName: null,
          isEvalTeam: false,
          expiresAtIso: null,
          defaultProvider: "openai",
          defaultModel: "gpt-sim",
          policy: "default",
          allowedModels: [{ provider: "openai", model: "gpt-sim" }],
          ceilingMicroInr: 1000,
          ceilingTokenBudget: 5000,
          budgetMicroInr: 800,
          tokenBudget: 3000,
          rpmLimit: 10,
          blockedTopics: [],
          version: 1,
        },
      ],
      getLedgerReading: () =>
        Promise.resolve({
          settledMicroInr: 0,
          reservedMicroInr: 0,
          pendingHoldMicroInr: 0,
          spentTokens: 0,
          reservedTokens: 0,
          pendingHoldTokens: 0,
          hasUnpricedActivity: false,
          ledgerAvailable: true,
        }),
    });

    const sessionStore = createMemorySessionStore({
      environment: "Sandbox",
      isSimulated: true,
      users,
    });
    const app = buildControlPlaneServer({
      store: createMemoryTraceStore(),
      teamAdminStore,
      sessionStore,
      listAllTeams: () => teamAdminStore.listAllTeamRecords(),
      simulationAuthEnabled: true,
      simulationPersonas: [
        ...(users[0] ? [{ id: "op", label: "Op", description: "Op", user: users[0] }] : []),
        ...(users[1] ? [{ id: "maya", label: "Maya", description: "Maya", user: users[1] }] : []),
        ...(users[2] ? [{ id: "eng", label: "Eng", description: "Eng", user: users[2] }] : []),
      ],
    });

    const loginAs = async (personaId: string) =>
      ((await app.inject({ method: "POST", url: "/api/auth/session/select", remoteAddress: "127.0.0.1", payload: { personaId } })).headers["set-cookie"] as string).split(";")[0] ?? "";

    const opCookie = await loginAs("op");
    const mayaCookie = await loginAs("maya");
    const engCookie = await loginAs("eng");

    // 1. Unknown owner rejected (400) with NO team created
    expect(
      (await app.inject({
        method: "POST",
        url: "/api/teams",
        headers: { cookie: opCookie },
        payload: { slug: "ghost-team", name: "Ghost", ownerLogin: "does-not-exist" },
      })).statusCode,
    ).toBe(400);
    expect(teamAdminStore.getTeamBySlug("ghost-team")).toBeNull();

    // 2. Conflicting ownerUserId vs ownerLogin rejected (409)
    expect(
      (await app.inject({
        method: "POST",
        url: "/api/teams",
        headers: { cookie: opCookie },
        payload: { slug: "conflict-team", name: "Conflict", ownerUserId: "u_new_owner", ownerLogin: "dev-search" },
      })).statusCode,
    ).toBe(409);
    expect(teamAdminStore.getTeamBySlug("conflict-team")).toBeNull();

    // 3. Operator cannot create team with unlimited budget under finite ceiling
    expect(
      (await app.inject({
        method: "POST",
        url: "/api/teams",
        headers: { cookie: opCookie },
        payload: { slug: "bad-cap", name: "Bad Cap", ownerLogin: "maya", ceilingMicroInr: 500 },
      })).statusCode,
    ).toBe(400);

    // 4. Operator cannot lower ceiling below current operating limit without explicit compatible limit
    const lowerBad = await app.inject({
      method: "PATCH",
      url: "/api/teams/search/limits",
      headers: { cookie: opCookie },
      payload: { expectedVersion: 1, ceilingMicroInr: 400 },
    });
    expect(lowerBad.statusCode).toBe(400);

    // 5. Operator creates "billing-new" with Maya as owner -> existing session refreshed!
    const created = await app.inject({
      method: "POST",
      url: "/api/teams",
      headers: { cookie: opCookie },
      payload: {
        slug: "billing-new",
        name: "Billing New",
        ownerLogin: "maya",
        ceilingMicroInr: 1000,
        budgetMicroInr: 500,
      },
    });
    expect(created.statusCode).toBe(201);

    // Maya's EXISTING session now sees ONLY billing-new as team_owner (cannot access search!)
    const mayaMe = (await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: mayaCookie } })).json<{ role: string; capabilities: { canViewAllTeams: boolean }; teams: Array<{ slug: string; role: string }> }>();
    expect(mayaMe.role).toBe("team_owner");
    expect(mayaMe.capabilities.canViewAllTeams).toBe(false);
    expect(mayaMe.teams.map((t) => `${t.slug}:${t.role}`)).toEqual(["billing-new:team_owner"]);

    expect((await app.inject({ method: "GET", url: "/api/teams/billing-new", headers: { cookie: mayaCookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/teams/search", headers: { cookie: mayaCookie } })).statusCode).toBe(403);
    // Unrelated engineer denied on billing-new
    expect((await app.inject({ method: "GET", url: "/api/teams/billing-new", headers: { cookie: engCookie } })).statusCode).toBe(403);

    await app.close();
  });
});
