#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 04B end-to-end simulation.
 * Runs the REAL Fastify gateway, REAL Fastify control-plane, and a controlled
 * loopback synthetic upstream sharing ONE isolated team/key/budget/trace store.
 *
 * Flags:
 *   --serve     Keep gateway (:3001) and control-plane (:3002) running for `dev:live`.
 *   --teams=40  Seed 40 teams to exercise search, sorting, and 10/page pagination.
 *
 * NEVER prints raw API key secrets. Explicitly labeled SIMULATION ONLY.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createMemoryOverviewStore,
  createMemoryTeamAdminStore,
  createMemoryTraceStore,
} from "../packages/db/dist/index.js";
import { createOpenAiAdapter } from "../packages/provider-adapters/dist/index.js";
import { createMemorySessionStore } from "../services/control-plane/dist/auth.js";
import { buildControlPlaneServer } from "../services/control-plane/dist/server.js";
import { createMemoryBudgetLedger, getUtcPeriodInfo } from "../services/gateway/dist/accounting.js";
import { systemClock } from "../services/gateway/dist/clock.js";
import { createMemoryRateLimiter } from "../services/gateway/dist/rateLimiter.js";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";

const args = process.argv.slice(2);
const serveMode = args.includes("--serve");
const teamsArg = args.find((a) => a.startsWith("--teams="));
const teamCount = teamsArg ? Math.max(4, Math.min(40, Number(teamsArg.split("=")[1]) || 4)) : 4;

const PEPPER = "0123456789abcdef0123456789abcdef";
const PRICES = [
  {
    id: "pr_04b_o",
    provider: "openai",
    model: "gpt-sim",
    promptMicroInrPer1k: 2000,
    completionMicroInrPer1k: 4000,
    fxRevision: "fx-sim-04b",
  },
];

function startSyntheticUpstream() {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_sim_04b",
          choices: [{ index: 0, message: { role: "assistant", content: "sim-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      );
    });
    srv.listen(0, "127.0.0.1", () => resolve({ server: srv, port: srv.address().port }));
  });
}

async function main() {
  const upstream = await startSyntheticUpstream();
  const ledger = createMemoryBudgetLedger(systemClock, PRICES);
  const rateLimiter = createMemoryRateLimiter(systemClock);
  const traceStore = createMemoryTraceStore();
  const traceEvents = [];

  const initialTeams = [
    {
      id: "team_support",
      slug: "support",
      name: "Support",
      environment: "sandbox",
      ownerUserId: "u_owner",
      ownerLogin: "support-owner",
      ownerDisplayName: "Support Owner",
      isEvalTeam: false,
      expiresAtIso: null,
      defaultProvider: "openai",
      defaultModel: "gpt-sim",
      policy: "default",
      allowedModels: [{ provider: "openai", model: "gpt-sim" }],
      ceilingMicroInr: 10_000_000,
      ceilingTokenBudget: 100_000,
      budgetMicroInr: 2_000_000,
      tokenBudget: 50_000,
      rpmLimit: 20,
      blockedTopics: [],
      version: 1,
    },
    {
      id: "team_search",
      slug: "search",
      name: "Search",
      environment: "sandbox",
      ownerUserId: "u_search_owner",
      ownerLogin: "search-owner",
      ownerDisplayName: "Search Owner",
      isEvalTeam: false,
      expiresAtIso: null,
      defaultProvider: "openai",
      defaultModel: "gpt-sim",
      policy: "default",
      allowedModels: [{ provider: "openai", model: "gpt-sim" }],
      ceilingMicroInr: 5_000_000,
      ceilingTokenBudget: 50_000,
      budgetMicroInr: 1_000_000,
      tokenBudget: 25_000,
      rpmLimit: 20,
      blockedTopics: [],
      version: 1,
    },
    {
      id: "team_eval",
      slug: "eval-smoke",
      name: "Eval Smoke",
      environment: "sandbox",
      ownerUserId: "u_op",
      ownerLogin: "ops-lead",
      ownerDisplayName: "Platform Operator",
      isEvalTeam: true,
      expiresAtIso: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      defaultProvider: "openai",
      defaultModel: "gpt-sim",
      policy: "default",
      allowedModels: [{ provider: "openai", model: "gpt-sim" }],
      ceilingMicroInr: 500_000,
      ceilingTokenBudget: 10_000,
      budgetMicroInr: 500_000,
      tokenBudget: 10_000,
      rpmLimit: 10,
      blockedTopics: [],
      version: 1,
    },
  ];
  for (let i = initialTeams.length; i < teamCount; i += 1) {
    initialTeams.push({
      id: `team_extra_${i + 1}`,
      slug: `team-${i + 1}`,
      name: `Product Team ${i + 1}`,
      environment: "sandbox",
      ownerUserId: "u_op",
      ownerLogin: "ops-lead",
      ownerDisplayName: "Platform Operator",
      isEvalTeam: false,
      expiresAtIso: null,
      defaultProvider: "openai",
      defaultModel: "gpt-sim",
      policy: "default",
      allowedModels: [{ provider: "openai", model: "gpt-sim" }],
      ceilingMicroInr: 2_000_000,
      ceilingTokenBudget: 20_000,
      budgetMicroInr: 1_000_000,
      tokenBudget: 10_000,
      rpmLimit: 20,
      blockedTopics: [],
      version: 1,
    });
  }

  const teamAdminStore = createMemoryTeamAdminStore({
    pepper: PEPPER,
    initialTeams,
    getLedgerReading: async (teamId, periodKey) => {
      const s = await ledger.getSummary(teamId, periodKey);
      const holds = await ledger.listPendingHolds(teamId);
      const pendingInr = holds
        .filter((h) => h.periodKey === periodKey && h.status === "pending_hold")
        .reduce((acc, h) => acc + h.reservedMicroInr, 0);
      const pendingTok = holds
        .filter((h) => h.periodKey === periodKey && h.status === "pending_hold")
        .reduce((acc, h) => acc + h.reservedTokens, 0);
      return {
        settledMicroInr: s.spentMicroInr,
        reservedMicroInr: s.reservedMicroInr,
        pendingHoldMicroInr: pendingInr,
        spentTokens: s.spentTokens,
        reservedTokens: s.reservedTokens,
        pendingHoldTokens: pendingTok,
        hasUnpricedActivity: false,
        ledgerAvailable: true,
      };
    },
  });

  // Seed realistic cross-team traffic including 5 failures (1 blocked) & 6 recovered!
  const nowMs = Date.now();
  const seedEvent = async (team, idx, opts = {}) => {
    const ev = {
      schemaVersion: 2,
      eventId: `evt_seed_${team.slug}_${idx}`,
      requestId: `req_seed_${team.slug}_${idx}`,
      teamId: team.id,
      teamSlug: team.slug,
      route: "/v1/chat/completions",
      environment: "sandbox",
      requestedModel: "auto",
      routingPolicy: "default",
      routingReason: "Synthetic 04B overview seed.",
      startedAtIso: new Date(nowMs - (3 + idx * 3) * 60 * 1000).toISOString(),
      finishedAtIso: new Date(nowMs - (3 + idx * 3) * 60 * 1000 + (opts.ms ?? 450)).toISOString(),
      totalDurationMs: opts.ms ?? 450,
      gatewayStatus: opts.status ?? "delivered",
      finishReason: opts.status === "error" ? null : "stop",
      errorCode: opts.errorCode ?? null,
      streamed: Boolean(opts.streamed),
      usedFallback: Boolean(opts.fallback),
      finalProvider: opts.status === "error" ? null : "openai",
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: 10,
      completionTokens: 10,
      totalTokens: 20,
      costMicroInr: opts.status === "error" ? 0 : 60,
      usagePending: false,
      costStatus: opts.status === "error" ? "confirmed_zero" : "settled",
      ...(opts.policyDecision ? { policyDecision: opts.policyDecision, policyCode: opts.policyCode } : {}),
      attempts: [],
    };
    traceEvents.push(ev);
    await traceStore.upsertTraceEvent(ev);
  };

  const seedLedgerAttempt = async (team, attemptId, requestId, promptTokens, completionTokens, occurredAtIso, pending = false) => {
    const resv = await ledger.reserve({
      teamId: team.id,
      requestId,
      attemptId,
      attemptKind: "primary",
      priceRevisionId: PRICES[0].id,
      fxRevision: PRICES[0].fxRevision,
      tokenLimit: team.tokenBudget,
      microInrLimit: team.budgetMicroInr,
      estimatedTokens: Math.max(10, promptTokens + completionTokens),
      estimatedMicroInr: 120,
    });
    assert.equal(resv.allowed, true);
    await ledger.settleAttempt({
      attemptId,
      attemptKind: "primary",
      reservationId: resv.reservation.id,
      teamId: team.id,
      requestId,
      periodKey: resv.reservation.periodKey,
      provider: "openai",
      model: "gpt-sim",
      price: PRICES[0],
      promptTokens: pending ? null : promptTokens,
      completionTokens: pending ? null : completionTokens,
      totalTokens: pending ? null : promptTokens + completionTokens,
      billable: true,
      uncertainOrMissingUsage: pending,
    });
    await ledger.finalizeReservation(resv.reservation.id);
    // Keep timestamp deterministic via returned records check; occurredAtIso noted for clarity.
    void occurredAtIso;
  };

  await seedEvent(initialTeams[0], 1, { status: "error", errorCode: "provider_upstream_error", ms: 900 });
  // Charged unsuccessful attempt in ledger!
  await seedLedgerAttempt(initialTeams[0], "att_err_charged_1", "req_seed_support_1", 10, 10, new Date(nowMs - 6 * 60 * 1000).toISOString(), false);
  await seedEvent(initialTeams[0], 2, { status: "error", errorCode: "blocked_topic_policy", policyDecision: "blocked_topic", policyCode: "blocked_topic_policy", ms: 12 });
  await seedEvent(initialTeams[1], 1, { status: "error", errorCode: "provider_upstream_error", ms: 1100 });
  await seedEvent(initialTeams[1], 2, { status: "interrupted", errorCode: "stream_idle_timeout", streamed: true, ms: 2400 });
  // Pending uncertain hold in ledger (subset of reserved, NOT settled yet)!
  await seedLedgerAttempt(initialTeams[1], "att_pending_hold_1", "req_seed_search_2", 10, 10, new Date(nowMs - 9 * 60 * 1000).toISOString(), true);
  await seedEvent(initialTeams[2], 1, { status: "error", errorCode: "schema_validation_failed", ms: 1500 });
  for (let i = 0; i < 6; i += 1) {
    await seedEvent(initialTeams[i % 3], 10 + i, { fallback: true, ms: 800 + i * 90 });
    await seedLedgerAttempt(initialTeams[i % 3], `att_fb_${i}`, `req_seed_${initialTeams[i % 3].slug}_${10 + i}`, 10, 10, new Date(nowMs - (12 + i * 2) * 60 * 1000).toISOString(), false);
  }
  for (let i = 0; i < 12; i += 1) {
    await seedEvent(initialTeams[i % initialTeams.length], 20 + i, { ms: 280 + i * 25 });
    await seedLedgerAttempt(initialTeams[i % initialTeams.length], `att_ok_${i}`, `req_seed_${initialTeams[i % initialTeams.length].slug}_${20 + i}`, 10, 10, new Date(nowMs - (15 + i * 2) * 60 * 1000).toISOString(), false);
  }
  // Dropped trace event whose authoritative ledger attempt IS STILL BILLED!
  await seedLedgerAttempt(initialTeams[0], "att_dropped_trace_1", "req_dropped_1", 10, 10, new Date(nowMs - 5 * 60 * 1000).toISOString(), false);

  let currentOverviewTeams = [];
  let currentOverviewAttempts = [];
  let currentOverviewHolds = [];
  const syncOverviewSnapshot = async () => {
    currentOverviewTeams = await teamAdminStore.listAllTeamRecords();
    currentOverviewAttempts = (await ledger.listAttemptRecords?.()) ?? [];
    currentOverviewHolds = await ledger.listPendingHolds();
  };
  await syncOverviewSnapshot();

  const overviewStore = createMemoryOverviewStore(() => ({
    teams: currentOverviewTeams,
    events: traceEvents,
    // Authoritative attempt ledger shared identically with team statements!
    ledgerUsage: currentOverviewAttempts.map((a) => ({
      teamId: a.teamId,
      attemptId: a.attemptId,
      occurredAtIso: a.occurredAtIso,
      status: a.status,
      costMicroInr: a.costMicroInr,
    })),
    pendingHolds: currentOverviewHolds.map((h) => ({
      teamId: h.teamId,
      createdAtIso: h.createdAtIso,
    })),
    droppedEventCount: 1,
    unobservedRanges: [
      { fromIso: new Date(nowMs - 45 * 60 * 1000).toISOString(), toIso: new Date(nowMs - 40 * 60 * 1000).toISOString() },
    ],
  }));

  const gateway = buildGatewayServer({
    authenticator: { authenticate: (k) => teamAdminStore.authenticateKey(k) },
    adapters: {
      openai: createOpenAiAdapter({ apiKey: "syn-o", baseUrl: `http://127.0.0.1:${upstream.port}/v1` }),
    },
    traceBuffer: new NonBlockingTraceBuffer({
      capacity: 64,
      publisher: {
        publish: async (ev) => {
          traceEvents.push(ev);
          await traceStore.upsertTraceEvent(ev);
        },
      },
    }),
    rateLimiter,
    budgetLedger: ledger,
    clock: systemClock,
  });

  const seededUsers = [
    { userId: "u_op", login: "ops-lead", displayName: "Platform Operator", globalRole: "platform_operator", memberships: [] },
    {
      userId: "u_owner",
      login: "support-owner",
      displayName: "Support Owner",
      globalRole: "unassigned",
      memberships: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox", role: "team_owner" }],
    },
    {
      userId: "u_search_owner",
      login: "search-owner",
      displayName: "Search Owner",
      globalRole: "unassigned",
      memberships: [{ id: "team_search", slug: "search", name: "Search", environment: "sandbox", role: "team_owner" }],
    },
    {
      userId: "u_checkout_owner",
      login: "checkout-owner",
      displayName: "Checkout Owner",
      globalRole: "unassigned",
      memberships: [],
    },
    {
      userId: "u_eng",
      login: "support-eng",
      displayName: "Support Engineer",
      globalRole: "unassigned",
      memberships: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox", role: "team_engineer" }],
    },
    { userId: "u_fin", login: "finance-viewer", displayName: "Finance Viewer", globalRole: "aggregate_viewer", memberships: [] },
    { userId: "u_none", login: "new-hire", displayName: "Unassigned User", globalRole: "unassigned", memberships: [] },
  ];
  const sessionStore = createMemorySessionStore({
    environment: "Sandbox",
    isSimulated: true,
    users: seededUsers,
  });
  const personas = [
    { id: "operator", label: "Platform Operator", description: "Creates teams, sets ceilings, full overview & traces", user: seededUsers[0] },
    { id: "owner", label: "Support Owner", description: "Manages Support keys and limits within ceiling", user: seededUsers[1] },
    { id: "engineer", label: "Support Engineer", description: "Read-only Support budget, activity & traces", user: seededUsers[4] },
    { id: "aggregate", label: "Finance Viewer (aggregate only)", description: "Aggregate counts and spend only", user: seededUsers[5] },
    { id: "unassigned", label: "Unassigned User", description: "No workspace permissions", user: seededUsers[6] },
  ];

  const liveOverviewStore = {
    async getOverview(opts) {
      await syncOverviewSnapshot();
      return overviewStore.getOverview(opts);
    },
  };

  const controlPlane = buildControlPlaneServer({
    store: traceStore,
    overviewStore: liveOverviewStore,
    teamAdminStore,
    sessionStore,
    listAllTeams: () => teamAdminStore.listAllTeamRecords(),
    lookupTeamBySlug: async (slug) => {
      const t = teamAdminStore.getTeamBySlug(slug);
      return t ? { id: t.id, slug: t.slug, name: t.name, environment: t.environment } : null;
    },
    simulationAuthEnabled: true,
    simulationPersonas: personas,
    environmentLabel: "Sandbox",
    isSimulated: true,
    isProduction: false,
    getDroppedEventCount: () => 1,
  });

  if (serveMode) {
    await gateway.listen({ host: "127.0.0.1", port: 3001 });
    await controlPlane.listen({ host: "127.0.0.1", port: 3002 });
    console.log(
      `Veyra 04B SIM running: gateway=http://127.0.0.1:3001 control-plane=http://127.0.0.1:3002 (${teamCount} teams, SIMULATION ONLY). Start UI: pnpm dev:live`,
    );
    return;
  }

  await gateway.listen({ host: "127.0.0.1", port: 0 });
  await controlPlane.listen({ host: "127.0.0.1", port: 0 });
  const gwUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  const cpUrl = `http://127.0.0.1:${controlPlane.server.address().port}`;

  try {
    const login = async (personaId) => {
      const r = await fetch(`${cpUrl}/api/auth/session/select`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personaId }),
      });
      assert.equal(r.status, 200);
      return (r.headers.get("set-cookie") ?? "").split(";")[0];
    };

    const opCookie = await login("operator");
    const ownerCookie = await login("owner");
    const engCookie = await login("engineer");

    // 1. Cross-team activity team=all returns ALL 5 failures across Support, Search, Eval!
    const allFailRes = await fetch(`${cpUrl}/api/activity?team=all&outcome=failed_interrupted`, { headers: { cookie: opCookie } });
    assert.equal(allFailRes.status, 200);
    const allFail = await allFailRes.json();
    assert.equal(allFail.requests.length, 5);
    assert.ok(new Set(allFail.requests.map((r) => r.team)).size >= 3);

    // 2. Operator creates new team with NO implicit secret
    const createRes = await fetch(`${cpUrl}/api/teams`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({
        slug: "checkout-ops",
        name: "Checkout Ops",
        ownerLogin: "checkout-owner",
        budgetMicroInr: 100_000,
        ceilingMicroInr: 500_000,
      }),
    });
    assert.equal(createRes.status, 201);

    // 3. Unauthorized mutations rejected (403) + CSRF cross-origin rejected (403)
    assert.equal(
      (await fetch(`${cpUrl}/api/teams`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ slug: "bad", name: "Bad", ownerLogin: "x" }),
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${cpUrl}/api/teams/support/keys`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: engCookie },
        body: JSON.stringify({ label: "nope", rpmLimit: 5 }),
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${cpUrl}/api/teams/support/keys`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie, origin: "https://evil.invalid" },
        body: JSON.stringify({ label: "csrf", rpmLimit: 5 }),
      })).status,
      403,
    );

    // 4. Support owner issues TWO keys (rpm=1 and rpm=5) with Cache-Control: no-store
    const k1Res = await fetch(`${cpUrl}/api/teams/support/keys`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ label: "worker-a", rpmLimit: 1 }),
    });
    assert.equal(k1Res.status, 201);
    assert.equal(k1Res.headers.get("cache-control"), "no-store");
    const k1 = await k1Res.json();

    const k2Res = await fetch(`${cpUrl}/api/teams/support/keys`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ label: "worker-b", rpmLimit: 5 }),
    });
    assert.equal(k2Res.status, 201);
    const k2 = await k2Res.json();

    // 5. Key 1 inference -> 200, second call hits per-key RPM=1 -> 429, Key 2 succeeds independently!
    const call1 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${k1.secret}` },
      body: JSON.stringify({ model: "auto", max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(call1.status, 200);
    const call1Rpm = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${k1.secret}` },
      body: JSON.stringify({ model: "auto", max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(call1Rpm.status, 429);
    const call2 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${k2.secret}` },
      body: JSON.stringify({ model: "auto", max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(call2.status, 200);

    // 6. Owner checks statement & overview agree on authoritative ledger spend!
    const detail = await (await fetch(`${cpUrl}/api/teams/support`, { headers: { cookie: ownerCookie } })).json();
    const ov = await (await fetch(`${cpUrl}/api/overview?team=support&from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, { headers: { cookie: ownerCookie } })).json();
    assert.equal(ov.settledMicroInr, detail.inr.settled, "Overview and Team statement must match on identical authoritative ledger attempts");
    assert.ok(detail.inr.settled >= 240);
    const allOv = await (await fetch(`${cpUrl}/api/overview?from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, { headers: { cookie: opCookie } })).json();
    assert.ok(allOv.teams.some((t) => t.teamSlug === "checkout-ops"), "Newly created team must appear in dynamic overview roster");
    assert.ok(allOv.pendingHoldCount >= 1, "Pending holds must reflect actual ledger holds");
    assert.equal(
      (await fetch(`${cpUrl}/api/teams/support/limits`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ expectedVersion: detail.team.version, budgetMicroInr: 100 }),
      })).status,
      200,
    );
    assert.equal(
      (await fetch(`${cpUrl}/api/teams/support/limits`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ expectedVersion: detail.team.version, budgetMicroInr: 999 }),
      })).status,
      409,
    );

    // 7. Subsequent request rejected 429 inr_budget_exceeded!
    const afterCap = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${k2.secret}` },
      body: JSON.stringify({ model: "auto", max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(afterCap.status, 429);

    // 8. Revoke Key 2 -> immediate 401 on next gateway call!
    const revRes = await fetch(`${cpUrl}/api/teams/support/keys/${k2.key.id}/revoke`, {
      method: "POST",
      headers: { cookie: ownerCookie },
    });
    assert.equal(revRes.status, 200);
    const afterRevoke = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${k2.secret}` },
      body: JSON.stringify({ model: "auto", max_tokens: 20, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(afterRevoke.status, 401);

    // 9. Audit log has zero raw secrets!
    const finalDetail = await (await fetch(`${cpUrl}/api/teams/support`, { headers: { cookie: ownerCookie } })).json();
    const auditText = JSON.stringify(finalDetail.audit);
    assert.ok(!auditText.includes(k1.secret));
    assert.ok(!auditText.includes(k2.secret));
    assert.ok(finalDetail.audit.length >= 4);

    console.log("SIM 04B PASSED (real gateway + real control-plane + shared isolated store, SIMULATION ONLY)");
    console.log(`  Cross-team team=all failures=${allFail.requests.length} across ${new Set(allFail.requests.map((r) => r.team)).size} teams`);
    console.log(`  Period=${getUtcPeriodInfo(systemClock.now()).periodKey} settledMicroInr=${finalDetail.inr.settled} auditEvents=${finalDetail.audit.length}`);
    console.log("  Verified: create team, 2-key issuance (no-store), dynamic per-key RPM, cap reduction 429, stale edit 409, CSRF/RBAC 403, immediate revoke 401, zero secrets in audit");
  } finally {
    await gateway.close();
    await controlPlane.close();
    await new Promise((r) => upstream.server.close(r));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
