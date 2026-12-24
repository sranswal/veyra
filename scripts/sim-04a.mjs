#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 04A multi-team workspace simulation.
 * Runs the real Fastify control-plane API with deterministic synthetic data
 * covering healthy traffic, recovered fallbacks, interrupted streams, policy blocks,
 * schema repairs, pending holds, unpriced attempts, dropped-trace ledger divergence,
 * unobserved time intervals, and zero-traffic teams.
 *
 * Flags:
 *   --serve      Keep control-plane running on 127.0.0.1:3002 for `dev:live` UI inspection.
 *   --teams=40   Seed a 40-team stress dataset (default: 4 realistic teams).
 *
 * Explicitly labeled SIMULATION — NOT live PostgreSQL, Redis, or real provider data.
 */
import assert from "node:assert/strict";
import { createMemoryOverviewStore, createMemoryTraceStore } from "../packages/db/dist/index.js";
import { createMemorySessionStore } from "../services/control-plane/dist/auth.js";
import { buildControlPlaneServer } from "../services/control-plane/dist/server.js";

const args = process.argv.slice(2);
const serveMode = args.includes("--serve");
const teamsArg = args.find((a) => a.startsWith("--teams="));
const teamCount = teamsArg ? Math.max(2, Math.min(40, Number(teamsArg.split("=")[1]) || 4)) : 4;

function buildSyntheticDataset(count) {
  const nowMs = Date.now();
  const baseTeams = [
    { id: "team_support", slug: "support", name: "Support", environment: "sandbox" },
    { id: "team_search", slug: "search", name: "Search", environment: "sandbox" },
    {
      id: "team_payments",
      slug: "payments-platform",
      name: "Payments & Settlement Platform Engineering",
      environment: "sandbox",
    },
    { id: "team_empty", slug: "logistics-new", name: "Logistics (No traffic)", environment: "sandbox" },
  ];

  const teams = [...baseTeams];
  for (let i = teams.length; i < count; i += 1) {
    teams.push({
      id: `team_stress_${i + 1}`,
      slug: `team-${i + 1}`,
      name: i % 7 === 0 ? `Enterprise Fulfilment Operations Unit ${i + 1}` : `Product Team ${i + 1}`,
      environment: "sandbox",
    });
  }

  const events = [];
  const ledgerUsage = [];
  const pendingHolds = [];
  let seq = 1;

  const pushReq = (team, opts) => {
    const id = `req_sim_${String(seq++).padStart(4, "0")}`;
    const ts = new Date(nowMs - opts.ageMin * 60 * 1000).toISOString();
    const ev = {
      schemaVersion: 2,
      eventId: `evt_${id}`,
      requestId: id,
      teamId: team.id,
      teamSlug: team.slug,
      route: "/v1/chat/completions",
      environment: "sandbox",
      requestedModel: "auto",
      routingPolicy: opts.policy ?? "default",
      routingReason: opts.reason ?? "Synthetic simulation traffic.",
      startedAtIso: ts,
      finishedAtIso: new Date(Date.parse(ts) + opts.durationMs).toISOString(),
      totalDurationMs: opts.durationMs,
      gatewayStatus: opts.status ?? "delivered",
      finishReason: opts.status === "error" ? null : "stop",
      errorCode: opts.errorCode ?? null,
      streamed: Boolean(opts.streamed),
      usedFallback: Boolean(opts.fallback),
      finalProvider: opts.status === "error" && !opts.provider ? null : (opts.provider ?? "openai"),
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: opts.redaction ?? {},
      promptTokens: opts.status === "error" && !opts.tokens ? null : (opts.tokens?.p ?? 40),
      completionTokens: opts.status === "error" && !opts.tokens ? null : (opts.tokens?.c ?? 25),
      totalTokens: opts.status === "error" && !opts.tokens ? null : (opts.tokens?.p ?? 40) + (opts.tokens?.c ?? 25),
      costMicroInr: opts.pending ? null : (opts.costMicroInr ?? 85_000),
      usagePending: Boolean(opts.pending),
      costStatus: opts.pending ? "pending" : opts.unpriced ? "unpriced" : (opts.costMicroInr ?? 85_000) === 0 ? "confirmed_zero" : "settled",
      ...(opts.policyDecision ? { policyDecision: opts.policyDecision, policyCode: opts.policyCode } : {}),
      ...(opts.schemaStatus ? { schemaValidationStatus: opts.schemaStatus, repairAttempted: opts.repairAttempted ?? false, repairCostMicroInr: opts.repairCost ?? null, repairDurationMs: opts.repairMs ?? null } : {}),
      attempts: opts.attempts ?? [
        {
          attemptId: `att_${id}_1`,
          ordinal: 1,
          attemptKind: "primary",
          provider: opts.provider ?? "openai",
          model: opts.provider === "groq" ? "llama-sim" : "gpt-sim",
          statusCode: opts.status === "error" ? 503 : 200,
          durationMs: opts.durationMs,
          timeToFirstTokenMs: opts.streamed ? Math.min(240, opts.durationMs) : null,
          outcome: opts.status === "interrupted" ? "interrupted" : opts.status === "error" ? "transient_error" : "ok",
          errorCode: opts.errorCode ?? null,
          isFallback: false,
          synthetic: false,
        },
      ],
    };
    events.push(ev);

    if (opts.pending) {
      pendingHolds.push({ teamId: team.id, createdAtIso: ts });
    } else if (opts.unpriced) {
      ledgerUsage.push({ teamId: team.id, attemptId: `att_${id}`, occurredAtIso: ts, status: "unpriced", costMicroInr: null });
    } else if ((opts.costMicroInr ?? 85_000) > 0) {
      ledgerUsage.push({
        teamId: team.id,
        attemptId: `att_${id}`,
        occurredAtIso: ts,
        status: "settled",
        costMicroInr: opts.costMicroInr ?? 85_000,
      });
    }
  };

  // Support: healthy + fallback recovery + interrupted + blocked + repaired + pending
  const support = teams[0];
  for (let i = 0; i < 8; i += 1) {
    pushReq(support, { ageMin: 6 + i * 5, durationMs: 420 + i * 60, costMicroInr: 180_000, streamed: i % 2 === 0 });
  }
  pushReq(support, {
    ageMin: 12,
    durationMs: 1420,
    fallback: true,
    provider: "groq",
    costMicroInr: 240_000,
    streamed: true,
    redaction: { phone: 1 },
    attempts: [
      { attemptId: `att_fb_1`, ordinal: 1, attemptKind: "primary", provider: "openai", model: "gpt-sim", statusCode: 503, durationMs: 410, timeToFirstTokenMs: null, outcome: "transient_error", errorCode: "provider_upstream_error", isFallback: false, synthetic: false },
      { attemptId: `att_fb_2`, ordinal: 2, attemptKind: "fallback", provider: "groq", model: "llama-sim", statusCode: 200, durationMs: 1010, timeToFirstTokenMs: 190, outcome: "ok", errorCode: null, isFallback: true, synthetic: false },
    ],
  });
  pushReq(support, { ageMin: 18, durationMs: 3200, status: "interrupted", errorCode: "stream_idle_timeout", streamed: true, pending: true });
  pushReq(support, { ageMin: 22, durationMs: 14, status: "error", errorCode: "blocked_topic_policy", policyDecision: "blocked_topic", policyCode: "blocked_topic_policy", costMicroInr: 0 });
  pushReq(support, { ageMin: 28, durationMs: 1650, schemaStatus: "invalid_repaired", repairAttempted: true, repairCost: 90_000, repairMs: 620, costMicroInr: 210_000 });
  pushReq(support, { ageMin: 34, durationMs: 910, unpriced: true });

  // Search: healthy, lower spend
  const search = teams[1];
  for (let i = 0; i < 6; i += 1) {
    pushReq(search, { ageMin: 4 + i * 7, durationMs: 280 + i * 40, provider: "groq", costMicroInr: 95_000 });
  }

  // Payments: high spend + long name
  const payments = teams[2];
  for (let i = 0; i < 5; i += 1) {
    pushReq(payments, { ageMin: 8 + i * 9, durationMs: 740 + i * 90, costMicroInr: 2_450_000 });
  }

  // Dropped trace whose spend STILL exists in the authoritative ledger!
  ledgerUsage.push({
    teamId: support.id,
    attemptId: "att_dropped_trace_spend",
    occurredAtIso: new Date(nowMs - 15 * 60 * 1000).toISOString(),
    status: "settled",
    costMicroInr: 1_500_000,
  });

  // Optional 40-team stress traffic
  for (let i = 4; i < teams.length; i += 1) {
    const t = teams[i];
    if (i % 5 === 0) continue; // keep several zero-traffic teams
    pushReq(t, { ageMin: 5 + (i % 45), durationMs: 300 + (i * 37) % 1800, costMicroInr: 50_000 + i * 35_000, fallback: i % 6 === 0, status: i % 11 === 0 ? "error" : "delivered" });
  }

  const unobservedRanges = [
    {
      fromIso: new Date(nowMs - 45 * 60 * 1000).toISOString(),
      toIso: new Date(nowMs - 40 * 60 * 1000).toISOString(),
    },
  ];

  return { teams, events, ledgerUsage, pendingHolds, droppedEventCount: 1, unobservedRanges };
}

async function main() {
  const dataset = buildSyntheticDataset(teamCount);
  const traceStore = createMemoryTraceStore();
  for (const ev of dataset.events) {
    await traceStore.upsertTraceEvent(ev);
  }
  const overviewStore = createMemoryOverviewStore(() => dataset);
  const sessionStore = createMemorySessionStore({
    environment: "Sandbox",
    isSimulated: true,
  });

  const personas = [
    {
      id: "operator",
      label: "Platform Operator",
      description: "Full overview and trace inspection across all teams",
      user: {
        userId: "u_op",
        login: "ops-lead",
        displayName: "Platform Operator",
        globalRole: "platform_operator",
        memberships: [],
      },
    },
    {
      id: "aggregate",
      label: "Finance Viewer (aggregate only)",
      description: "Team counts and spend without private trace access",
      user: {
        userId: "u_fin",
        login: "finance-viewer",
        displayName: "Finance Viewer",
        globalRole: "aggregate_viewer",
        memberships: [],
      },
    },
    {
      id: "engineer",
      label: "Support Engineer",
      description: "Scoped strictly to Support team activity and traces",
      user: {
        userId: "u_sup",
        login: "support-eng",
        displayName: "Support Engineer",
        globalRole: "unassigned",
        memberships: [
          {
            id: dataset.teams[0].id,
            slug: dataset.teams[0].slug,
            name: dataset.teams[0].name,
            environment: dataset.teams[0].environment,
            role: "team_engineer",
          },
        ],
      },
    },
    {
      id: "unassigned",
      label: "Unassigned User",
      description: "Authenticated identity with zero workspace access",
      user: {
        userId: "u_none",
        login: "new-hire",
        displayName: "Unassigned User",
        globalRole: "unassigned",
        memberships: [],
      },
    },
  ];

  const app = buildControlPlaneServer({
    store: traceStore,
    overviewStore,
    sessionStore,
    listAllTeams: async () => dataset.teams,
    lookupTeamBySlug: async (slug) => dataset.teams.find((t) => t.slug === slug) ?? null,
    simulationAuthEnabled: true,
    simulationPersonas: personas,
    environmentLabel: "Sandbox",
    isSimulated: true,
    isProduction: false,
    getDroppedEventCount: () => dataset.droppedEventCount,
  });

  if (serveMode) {
    await app.listen({ host: "127.0.0.1", port: 3002 });
    console.log(
      `Veyra 04A SIM control-plane listening on http://127.0.0.1:3002 (${dataset.teams.length} teams, SIMULATION ONLY). Start UI with: pnpm dev:live`,
    );
    return;
  }

  await app.listen({ host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const login = async (personaId) => {
      const r = await fetch(`${baseUrl}/api/auth/session/select`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personaId }),
      });
      assert.equal(r.status, 200);
      return (r.headers.get("set-cookie") ?? "").split(";")[0];
    };

    const opCookie = await login("operator");
    const ovRes = await fetch(`${baseUrl}/api/overview?buckets=12`, { headers: { cookie: opCookie } });
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.teams.length, dataset.teams.length);
    assert.equal(ov.isSimulated, true);
    assert.equal(ov.hasCoverageGap, true);
    assert.equal(ov.droppedEventCount, 1);

    const failedAct = await fetch(`${baseUrl}/api/activity?team=support&outcome=failed_interrupted`, {
      headers: { cookie: opCookie },
    });
    assert.equal(failedAct.status, 200);
    const failedBody = await failedAct.json();
    assert.ok(failedBody.requests.length >= 2);

    const aggCookie = await login("aggregate");
    assert.equal((await fetch(`${baseUrl}/api/overview`, { headers: { cookie: aggCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/activity?team=support`, { headers: { cookie: aggCookie } })).status, 403);

    const engCookie = await login("engineer");
    assert.equal((await fetch(`${baseUrl}/api/activity?team=search`, { headers: { cookie: engCookie } })).status, 403);

    const noneCookie = await login("unassigned");
    assert.equal((await fetch(`${baseUrl}/api/overview`, { headers: { cookie: noneCookie } })).status, 403);

    await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { cookie: opCookie } });
    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: opCookie } })).status, 401);

    console.log(`SIM 04A PASSED (${dataset.teams.length} teams, SIMULATION ONLY — NOT live Postgres/OAuth/Redis)`);
    console.log(`  Overview requests=${ov.totalRequests}, failed=${ov.failedInterrupted}, recovered=${ov.recoveredFallback}, settledMicroInr=${ov.settledMicroInr}, pendingHolds=${ov.pendingHoldCount}, unpriced=${ov.unpricedAttemptCount}`);
    console.log(`  RBAC verified: operator=200, aggregate=overview 200 / traces 403, engineer cross-team=403, unassigned=403, logout=401`);
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
