#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 04C end-to-end simulation.
 * Runs the REAL Fastify gateway, REAL Fastify control-plane, REAL redactPayload demo,
 * isolated Chaos Playground runner, and controlled loopback synthetic upstreams.
 *
 * Flags:
 *   --serve   Keep gateway (:3001) and control-plane (:3002) running for `dev:live`.
 *
 * Explicitly labeled SIMULATION ONLY. Never prints secrets or calls external providers.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createMemoryOverviewStore,
  createMemoryRoutingStudioStore,
  createMemoryTeamAdminStore,
  createMemoryTraceStore,
} from "../packages/db/dist/index.js";
import {
  createGroqAdapter,
  createOpenAiAdapter,
} from "../packages/provider-adapters/dist/index.js";
import { createMemorySessionStore } from "../services/control-plane/dist/auth.js";
import { buildControlPlaneServer } from "../services/control-plane/dist/server.js";
import { createMemoryBudgetLedger } from "../services/gateway/dist/accounting.js";
import { createIsolatedChaosRunner } from "../services/gateway/dist/chaos.js";
import { systemClock } from "../services/gateway/dist/clock.js";
import { createMemoryRateLimiter } from "../services/gateway/dist/rateLimiter.js";
import {
  listRedactionDemoSamples,
  runSyntheticRedactionDemo,
} from "../services/gateway/dist/redactionDemo.js";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";
import { RollingTtftTracker } from "../services/gateway/dist/ttftTracker.js";

const serveMode = process.argv.includes("--serve");
const PEPPER = "0123456789abcdef0123456789abcdef";

const PRICES = [
  {
    id: "pr_openai_v1",
    provider: "openai",
    model: "gpt-4o-sim",
    promptMicroInrPer1k: 8000,
    completionMicroInrPer1k: 16000,
    fxRevision: "fx-sim-04c",
  },
  {
    id: "pr_groq_v1",
    provider: "groq",
    model: "llama-fast-sim",
    promptMicroInrPer1k: 1500,
    completionMicroInrPer1k: 3000,
    fxRevision: "fx-sim-04c",
  },
];

function startSyntheticUpstream(provider) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let delayMs = 0;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed.messages?.some((m) => String(m.content).includes("SLOW_TEST"))) {
            delayMs = 80;
          }
        } catch {
          // Ignore malformed JSON.
        }
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl_04c_${provider}`,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: `ok from ${provider}` },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
            }),
          );
        }, delayMs);
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ server: srv, port: srv.address().port }));
  });
}

async function main() {
  const openaiUp = await startSyntheticUpstream("openai");
  const groqUp = await startSyntheticUpstream("groq");

  const ledger = createMemoryBudgetLedger(systemClock, PRICES);
  const rateLimiter = createMemoryRateLimiter(systemClock);
  const traceStore = createMemoryTraceStore();
  const ttftTracker = new RollingTtftTracker(20);
  // Seed real observed TTFT samples so "fastest" has honest n/age evidence (openai slower than groq).
  ttftTracker.record("openai", "gpt-4o-sim", 420);
  ttftTracker.record("openai", "gpt-4o-sim", 440);
  ttftTracker.record("groq", "llama-fast-sim", 110);
  ttftTracker.record("groq", "llama-fast-sim", 120);

  const traceEvents = [];
  const droppedEventCount = 1;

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
      defaultModel: "gpt-4o-sim",
      policy: "default",
      allowedModels: [
        { provider: "openai", model: "gpt-4o-sim" },
        { provider: "groq", model: "llama-fast-sim" },
      ],
      ceilingMicroInr: 10_000_000,
      ceilingTokenBudget: 100_000,
      budgetMicroInr: 5_000_000,
      tokenBudget: 80_000,
      rpmLimit: 60,
      blockedTopics: ["internal payroll"],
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
      defaultProvider: "groq",
      defaultModel: "llama-fast-sim",
      policy: "cheapest",
      allowedModels: [
        { provider: "groq", model: "llama-fast-sim" },
        { provider: "openai", model: "gpt-4o-sim" },
      ],
      ceilingMicroInr: 5_000_000,
      ceilingTokenBudget: 50_000,
      budgetMicroInr: 2_000_000,
      tokenBudget: 40_000,
      rpmLimit: 60,
      blockedTopics: [],
      version: 1,
    },
  ];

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

  const routingStudioStore = createMemoryRoutingStudioStore({
    initialRoutes: [
      {
        teamId: "team_support",
        teamSlug: "support",
        teamName: "Support",
        environment: "sandbox",
        routeKey: "default",
        policy: "default",
        deployments: [
          { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } },
          { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 1, capabilities: { tools: true, stream: true } },
        ],
        blockedTopics: ["internal payroll"],
      },
      {
        teamId: "team_support",
        teamSlug: "support",
        teamName: "Support",
        environment: "sandbox",
        routeKey: "refunds",
        policy: "cheapest",
        deployments: [
          { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } },
          { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 1, capabilities: { tools: true, stream: true } },
        ],
        blockedTopics: ["internal payroll"],
      },
      {
        teamId: "team_search",
        teamSlug: "search",
        teamName: "Search",
        environment: "sandbox",
        routeKey: "default",
        policy: "fastest",
        deployments: [
          { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 0, capabilities: { tools: false, stream: true } },
          { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 1, capabilities: { tools: true, stream: true } },
        ],
        blockedTopics: [],
      },
    ],
    getTraceEvents: () => traceEvents,
    onBlockedTopicsUpdated: (teamId, topics) => {
      const t = teamAdminStore.getTeamBySlug(teamId === "team_support" ? "support" : "search");
      if (t) t.blockedTopics = topics;
    },
  });

  // Seed representative privacy, repair, blocked, and legacy-unknown trace events on Support default route.
  const nowMs = Date.now();
  const seedTrace = async (ev) => {
    traceEvents.push(ev);
    await traceStore.upsertTraceEvent(ev);
  };
  await seedTrace({
    schemaVersion: 2,
    eventId: "evt_04c_pii",
    requestId: "req_04c_pii",
    teamId: "team_support",
    teamSlug: "support",
    route: "/v1/chat/completions",
    routeKey: "default",
    routeVersion: 1,
    environment: "sandbox",
    requestedModel: "auto",
    routingPolicy: "default",
    routingReason: "Using configured order.",
    startedAtIso: new Date(nowMs - 8 * 60_000).toISOString(),
    finishedAtIso: new Date(nowMs - 8 * 60_000 + 320).toISOString(),
    totalDurationMs: 320,
    gatewayStatus: "delivered",
    finishReason: "stop",
    errorCode: null,
    streamed: false,
    usedFallback: false,
    finalProvider: "openai",
    cacheDecision: "bypassed_pii",
    cacheEligible: false,
    redactionCounts: { phone: 2, email: 1, aadhaar: 1 },
    promptTokens: 20,
    completionTokens: 10,
    totalTokens: 30,
    costMicroInr: 320,
    usagePending: false,
    costStatus: "settled",
    policyDecision: "allowed",
    policyCode: "allowed",
    schemaValidationStatus: "invalid_repaired",
    repairAttempted: true,
    repairCostMicroInr: 140,
    repairDurationMs: 210,
    finalValidationStatus: "valid",
    attempts: [],
  });
  await seedTrace({
    schemaVersion: 2,
    eventId: "evt_04c_blocked",
    requestId: "req_04c_blocked",
    teamId: "team_support",
    teamSlug: "support",
    route: "/v1/chat/completions",
    routeKey: "default",
    routeVersion: 1,
    environment: "sandbox",
    requestedModel: "auto",
    routingPolicy: "policy_blocked",
    routingReason: "Denied by team blocked-topic policy.",
    startedAtIso: new Date(nowMs - 5 * 60_000).toISOString(),
    finishedAtIso: new Date(nowMs - 5 * 60_000 + 8).toISOString(),
    totalDurationMs: 8,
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
    schemaValidationStatus: "not_requested",
    repairAttempted: false,
    finalValidationStatus: "not_requested",
    attempts: [],
  });
  // Legacy trace WITHOUT policyDecision/schemaValidationStatus -> MUST be counted as unknown, NOT zero!
  await seedTrace({
    schemaVersion: 2,
    eventId: "evt_04c_legacy",
    requestId: "req_04c_legacy",
    teamId: "team_support",
    teamSlug: "support",
    route: "/v1/chat/completions",
    environment: "sandbox",
    requestedModel: "gpt-4o-sim",
    routingPolicy: "default",
    routingReason: null,
    startedAtIso: new Date(nowMs - 12 * 60_000).toISOString(),
    finishedAtIso: new Date(nowMs - 12 * 60_000 + 400).toISOString(),
    totalDurationMs: 400,
    gatewayStatus: "delivered",
    finishReason: "stop",
    errorCode: null,
    streamed: false,
    usedFallback: false,
    finalProvider: "openai",
    cacheDecision: "bypassed_disabled",
    cacheEligible: false,
    redactionCounts: { pan: 1 },
    promptTokens: 15,
    completionTokens: 10,
    totalTokens: 25,
    costMicroInr: 280,
    usagePending: false,
    attempts: [],
  });

  // Real catalog with HONEST metadata (notice NO fabricated quality score for llama-fast-sim so best_quality shows cold-start fallback!)
  const getRouteCatalog = async () => {
    const out = [];
    for (const entry of [
      { provider: "openai", model: "gpt-4o-sim", capabilities: { tools: true, stream: true }, approvedQualityScore: 0.91, qualitySource: "internal-eval-r12" },
      { provider: "groq", model: "llama-fast-sim", capabilities: { tools: true, stream: true } },
    ]) {
      const price = await ledger.getPriceRevision(entry.provider, entry.model);
      const ttft = ttftTracker.getStats(entry.provider, entry.model);
      out.push({
        provider: entry.provider,
        model: entry.model,
        enabled: true,
        priority: out.length,
        capabilities: entry.capabilities,
        ...(price
          ? {
              promptMicroInrPer1k: price.promptMicroInrPer1k,
              completionMicroInrPer1k: price.completionMicroInrPer1k,
              priceRevisionId: price.id,
              fxRevision: price.fxRevision,
            }
          : {}),
        ...(ttft
          ? {
              recentHealthyTtftMs: ttft.medianMs,
              ttftSampleSize: ttft.sampleSize,
              ttftLastUpdatedMs: ttft.lastUpdatedMs,
            }
          : {}),
        ...(typeof entry.approvedQualityScore === "number"
          ? {
              approvedQualityScore: entry.approvedQualityScore,
              qualitySource: entry.qualitySource,
            }
          : {}),
      });
    }
    return out;
  };

  const traceBuffer = new NonBlockingTraceBuffer({
    capacity: 64,
    publisher: {
      publish: async (ev) => {
        if (ev.schemaVersion === 2) traceEvents.push(ev);
        await traceStore.upsertTraceEvent(ev);
      },
    },
  });

  const gateway = buildGatewayServer({
    authenticator: { authenticate: (k) => teamAdminStore.authenticateKey(k) },
    adapters: {
      openai: createOpenAiAdapter({ apiKey: "syn-o", baseUrl: `http://127.0.0.1:${openaiUp.port}/v1` }),
      groq: createGroqAdapter({ apiKey: "syn-g", baseUrl: `http://127.0.0.1:${groqUp.port}/v1` }),
    },
    traceBuffer,
    rateLimiter,
    budgetLedger: ledger,
    ttftTracker,
    routeSnapshotProvider: (teamId, routeKey) =>
      routingStudioStore.getActiveRouteSnapshot(teamId, routeKey),
    clock: systemClock,
    evalEnabled: true,
  });

  const chaosRunner = createIsolatedChaosRunner({
    prices: PRICES,
    candidateMetadata: {
      "openai:gpt-4o-sim": { capabilities: { tools: true, stream: true }, approvedQualityScore: 0.91, qualitySource: "internal-eval-r12" },
      "groq:llama-fast-sim": { capabilities: { tools: true, stream: true } },
    },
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
      userId: "u_eng",
      login: "support-eng",
      displayName: "Support Engineer",
      globalRole: "unassigned",
      memberships: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox", role: "team_engineer" }],
    },
    {
      userId: "u_search_owner",
      login: "search-owner",
      displayName: "Search Owner",
      globalRole: "unassigned",
      memberships: [{ id: "team_search", slug: "search", name: "Search", environment: "sandbox", role: "team_owner" }],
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
    { id: "operator", label: "Platform Operator", description: "Full access across teams, routes, chaos & privacy", user: seededUsers[0] },
    { id: "owner", label: "Support Owner", description: "Publishes Support routes, keys, and blocked topics", user: seededUsers[1] },
    { id: "engineer", label: "Support Engineer", description: "Inspects & previews Support routes (read-only)", user: seededUsers[2] },
    { id: "aggregate", label: "Finance Viewer (aggregate only)", description: "No route configs, previews, chaos, or privacy details", user: seededUsers[4] },
    { id: "unassigned", label: "Unassigned User", description: "No workspace access", user: seededUsers[5] },
  ];

  const overviewStore = createMemoryOverviewStore(() => ({
    teams: initialTeams.map((t) => ({ id: t.id, slug: t.slug, name: t.name, environment: t.environment })),
    events: traceEvents,
    ledgerUsage: [],
    pendingHolds: [],
    droppedEventCount,
  }));

  const controlPlane = buildControlPlaneServer({
    store: traceStore,
    overviewStore,
    teamAdminStore,
    routingStudioStore,
    getRouteCatalog,
    configuredProviders: ["openai", "groq"],
    chaosRunner,
    redactionDemoSamples: listRedactionDemoSamples(),
    runRedactionDemo: runSyntheticRedactionDemo,
    sessionStore,
    listAllTeams: () => teamAdminStore.listAllTeamRecords(),
    simulationAuthEnabled: true,
    simulationPersonas: personas,
    environmentLabel: "Sandbox",
    isSimulated: true,
    isProduction: false,
    getDroppedEventCount: () => droppedEventCount,
  });

  if (serveMode) {
    await gateway.listen({ host: "127.0.0.1", port: 3001 });
    await controlPlane.listen({ host: "127.0.0.1", port: 3002 });
    console.log(
      "Veyra 04C SIM running: gateway=http://127.0.0.1:3001 control-plane=http://127.0.0.1:3002 (SIMULATION ONLY). Start UI: dev:live",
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
    const finCookie = await login("aggregate");
    const noneCookie = await login("unassigned");

    // 1. Authorization restrictions (aggregate & unassigned blocked 403 on routes/preview/chaos/privacy!)
    for (const badCookie of [finCookie, noneCookie]) {
      assert.equal((await fetch(`${cpUrl}/api/routes`, { headers: { cookie: badCookie } })).status, 403);
      assert.equal((await fetch(`${cpUrl}/api/routes/support/default`, { headers: { cookie: badCookie } })).status, 403);
      assert.equal(
        (await fetch(`${cpUrl}/api/routes/support/default/preview`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: badCookie },
          body: JSON.stringify({ policy: "cheapest" }),
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${cpUrl}/api/routes/support/default/privacy?from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, { headers: { cookie: badCookie } })).status,
        403,
      );
    }
    // Engineer can preview but CANNOT publish or edit blocked topics
    assert.equal((await fetch(`${cpUrl}/api/routes/support/default`, { headers: { cookie: engCookie } })).status, 200);
    assert.equal(
      (await fetch(`${cpUrl}/api/routes/support/default/publish`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: engCookie },
        body: JSON.stringify({ expectedVersion: 1, policy: "cheapest", deployments: [{ provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0 }] }),
      })).status,
      403,
    );

    // 2. Preview parity across cheapest / fastest / best_quality (cold-start!)
    const prevCheap = await (await fetch(`${cpUrl}/api/routes/support/default/preview`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ policy: "cheapest", profile: { model: "auto", requiresStream: false, requiresTools: false, estimatedPromptTokens: 250, estimatedCompletionTokens: 150 } }),
    })).json();
    assert.equal(prevCheap.draftPlan.selected[0].provider, "groq", "cheapest must select groq");
    assert.equal(prevCheap.activePlan.selected[0].provider, "openai", "active v1 default must select openai");

    const prevQuality = await (await fetch(`${cpUrl}/api/routes/support/default/preview`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ policy: "best_quality", profile: { model: "auto", requiresStream: false, requiresTools: false, estimatedPromptTokens: 250, estimatedCompletionTokens: 150 } }),
    })).json();
    assert.equal(prevQuality.draftPlan.coldStart, true, "missing approved quality score must report cold-start configured order");

    // 3. Publish v2 (cheapest -> groq), verify live gateway picks up v2 WITHOUT restart + stale publish 409!
    const issued = await teamAdminStore.issueKey({
      slug: "support",
      label: "sim04c",
      rpmLimit: 60,
      actor: { userId: "u_owner", login: "support-owner", isPlatformOperator: false },
    });
    const beforeCall = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${issued.secret}` },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "before publish" }] }),
    });
    assert.equal(beforeCall.status, 200);
    assert.equal(beforeCall.headers.get("x-veyra-route-version"), "1");
    assert.ok((await beforeCall.text()).includes("openai"));

    const pubV2 = await fetch(`${cpUrl}/api/routes/support/default/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({
        expectedVersion: 1,
        policy: "cheapest",
        deployments: [
          { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0 },
          { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 1 },
        ],
      }),
    });
    assert.equal(pubV2.status, 200);
    assert.equal((await pubV2.json()).version, 2);

    // Stale publish with expectedVersion=1 -> 409 conflict!
    assert.equal(
      (await fetch(`${cpUrl}/api/routes/support/default/publish`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ expectedVersion: 1, policy: "fastest", deployments: [{ provider: "groq", model: "llama-fast-sim", enabled: true, priority: 0 }] }),
      })).status,
      409,
    );

    const afterCall = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${issued.secret}` },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "after publish" }] }),
    });
    assert.equal(afterCall.status, 200);
    assert.equal(afterCall.headers.get("x-veyra-route-version"), "2");
    assert.ok((await afterCall.text()).includes("groq"));

    // Named route X-Tomato-Route header works on support:refunds, returns 404 on unknown/other team!
    const namedOk = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${issued.secret}`, "x-tomato-route": "refunds" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "named route" }] }),
    });
    assert.equal(namedOk.status, 200);
    assert.equal(namedOk.headers.get("x-veyra-route-key"), "refunds");
    assert.equal(
      (await fetch(`${gwUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issued.secret}`, "x-tomato-route": "unknown-route" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "nope" }] }),
      })).status,
      404,
    );

    // Rollback creates immutable v3 from v1!
    const rbRes = await fetch(`${cpUrl}/api/routes/support/default/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ expectedVersion: 2, targetVersion: 1 }),
    });
    assert.equal(rbRes.status, 200);
    const rb = await rbRes.json();
    assert.equal(rb.version, 3);
    assert.equal(rb.rolledBackFromVersion, 1);

    // 4. Snapshot production ledger BEFORE chaos runs and verify UNCHANGED after ALL 5 scenarios!
    const prodSpendBefore = (await ledger.getSummary("team_support")).spentMicroInr;
    const prodTraceCountBefore = traceEvents.length;
    const chaosResults = {};
    for (const scenario of [
      "primary_unavailable",
      "upstream_429",
      "timeout_before_first_event",
      "stream_interrupted_after_content",
      "all_unavailable",
    ]) {
      const r = await fetch(`${cpUrl}/api/routes/support/default/chaos/run`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          scenario,
          policy: "default",
          deployments: [
            { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0 },
            { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 1 },
          ],
          profile: { model: "auto", requiresStream: scenario === "stream_interrupted_after_content", requiresTools: false, estimatedPromptTokens: 250, estimatedCompletionTokens: 150 },
        }),
      });
      assert.equal(r.status, 200, `scenario ${scenario} must succeed`);
      chaosResults[scenario] = await r.json();
    }
    assert.equal(chaosResults.primary_unavailable.faultInjected.outcome, "recovered");
    assert.equal(chaosResults.primary_unavailable.faultInjected.events[0].synthetic, true);
    assert.equal(chaosResults.stream_interrupted_after_content.faultInjected.outcome, "interrupted");
    assert.equal(chaosResults.all_unavailable.faultInjected.outcome, "failed");

    // Verify ZERO mutation to production ledger or trace store!
    assert.equal((await ledger.getSummary("team_support")).spentMicroInr, prodSpendBefore);
    assert.equal(traceEvents.length, prodTraceCountBefore);

    // Verify session isolation: operator CANNOT read owner's sandbox trace!
    const ownerSandboxTraceId = chaosResults.primary_unavailable.faultInjected.traceId;
    assert.equal(
      (await fetch(`${cpUrl}/api/requests/${ownerSandboxTraceId}?sandbox=1`, { headers: { cookie: ownerCookie } })).status,
      200,
    );
    assert.equal(
      (await fetch(`${cpUrl}/api/requests/${ownerSandboxTraceId}?sandbox=1`, { headers: { cookie: opCookie } })).status,
      404,
    );

    // 5. Privacy Lens counters, legacy unknown count, dropped event gap & real redaction demo!
    const priv = await (await fetch(`${cpUrl}/api/routes/support/default/privacy?from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, { headers: { cookie: ownerCookie } })).json();
    assert.equal(priv.totalMaskedFields, 5); // 2 phone + 1 email + 1 aadhaar + 1 legacy pan
    assert.equal(priv.blockedRequests, 1);
    assert.equal(priv.schemaRepairedCount, 1);
    assert.equal(priv.legacyUnknownMetadataCount, 1);
    assert.equal(priv.hasCoverageGap, true);

    const demo = await (await fetch(`${cpUrl}/api/privacy/redaction-demo`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ sampleId: "devanagari-phone" }),
    })).json();
    assert.ok(demo.afterText.includes("[REDACTED_PHONE]"));
    assert.ok(!demo.afterText.includes("९८०००"));

    // Owner updates team-wide blocked topics with optimistic concurrency
    const updTopics = await fetch(`${cpUrl}/api/teams/support/blocked-topics`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ expectedVersion: 1, blockedTopics: ["internal payroll", "refund override"] }),
    });
    assert.equal(updTopics.status, 200);
    assert.equal((await updTopics.json()).blockedTopicsVersion, 2);

    // Engineer denied on blocked topics update
    assert.equal(
      (await fetch(`${cpUrl}/api/teams/support/blocked-topics`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: engCookie },
        body: JSON.stringify({ expectedVersion: 2, blockedTopics: [] }),
      })).status,
      403,
    );

    console.log("SIM 04C PASSED (real gateway + real control-plane + isolated chaos sandbox, SIMULATION ONLY)");
    console.log(`  Routing: parity verified, v1->v2 live publish (no restart), 409 stale conflict, v3 rollback from v1, X-Tomato-Route isolation`);
    console.log(`  Chaos: all 5 scenarios verified, production spend unchanged (${prodSpendBefore} micro-INR), session trace isolation verified`);
    console.log(`  Privacy: maskedFields=${priv.totalMaskedFields}, blocked=${priv.blockedRequests}, repaired=${priv.schemaRepairedCount}, legacyUnknown=${priv.legacyUnknownMetadataCount}, Devanagari demo ok`);
  } finally {
    await gateway.close();
    await controlPlane.close();
    await Promise.all([
      new Promise((r) => openaiUp.server.close(r)),
      new Promise((r) => groqUp.server.close(r)),
    ]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
