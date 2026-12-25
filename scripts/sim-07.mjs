#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 07 Semantic Cache simulation.
 * Uses REAL Fastify gateway, REAL control-plane, accounting, trace store,
 * isolated memory vector store, and controlled HTTP provider.
 *
 * NOTE: Uses deterministic test embedder unless VEYRA_EMBEDDER_URL points to a
 * live local Transformers.js MiniLM server — NEVER reports fake embeddings as
 * real MiniLM semantic quality!
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  SEMANTIC_CACHE_CALIBRATION_PAIRS,
  SEMANTIC_CACHE_HELD_OUT_PAIRS,
  cosineSimilarity,
  evaluatePairSafety,
} from "../packages/contracts/dist/index.js";
import {
  createMemoryOverviewStore,
  createMemoryRoutingStudioStore,
  createMemorySemanticCacheStore,
  createMemoryTeamAdminStore,
  createMemoryTraceStore,
} from "../packages/db/dist/index.js";
import { createOpenAiAdapter } from "../packages/provider-adapters/dist/index.js";
import { createMemorySessionStore } from "../services/control-plane/dist/auth.js";
import { buildControlPlaneServer } from "../services/control-plane/dist/server.js";
import { createMemoryBudgetLedger } from "../services/gateway/dist/accounting.js";
import {
  createDeterministicTestEmbedder,
  createLocalHttpEmbeddingClient,
} from "../services/gateway/dist/embedder.js";
import { createMemoryRateLimiter } from "../services/gateway/dist/rateLimiter.js";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";

const serveMode = process.argv.includes("--serve");
const useRealEmbedder = Boolean(process.env.VEYRA_EMBEDDER_URL);
const PEPPER = "0123456789abcdef0123456789abcdef";

async function main() {
  let providerHits = 0;
  let fakeNowMs = Date.parse("2026-12-25T00:00:00Z");
  const clock = {
    now: () => fakeNowMs,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    random: () => 0.5,
  };

  const openaiUp = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      providerHits += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const q = String(body.messages?.[body.messages.length - 1]?.content ?? "");
      const ans = /cancel/i.test(q)
        ? "You can cancel a pending refund request from the Orders screen before settlement."
        : /ORD-\d+/i.test(q)
          ? "Please check your personal order status in the Orders tab."
          : "You have 7 days from delivery (UTC) to request a refund for damaged items.";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `up_07_${providerHits}`,
          model: "gpt-4o-sim",
          choices: [{ index: 0, message: { role: "assistant", content: ans }, finish_reason: "stop" }],
          usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
        }),
      );
    });
  });
  await new Promise((r) => openaiUp.listen(0, "127.0.0.1", r));
  const openaiPort = openaiUp.address().port;

  let failEmbed = false;
  const embedder = useRealEmbedder
    ? createLocalHttpEmbeddingClient({ baseUrl: process.env.VEYRA_EMBEDDER_URL })
    : createDeterministicTestEmbedder({ shouldFail: () => failEmbed });

  const cacheStore = createMemorySemanticCacheStore([
    {
      teamId: "team_a",
      environment: "sandbox",
      routeKey: "faq",
      enabled: true,
      approvedFaqOnly: true,
      similarityThreshold: 0.65,
      ttlSeconds: 60,
      knowledgeRevision: "kb-v1",
      embeddingModelRevision: embedder.modelRevision,
      revision: 1,
      updatedByLogin: "system-seed",
      updatedAtIso: new Date(fakeNowMs).toISOString(),
    },
    {
      teamId: "team_b",
      environment: "sandbox",
      routeKey: "faq",
      enabled: true,
      approvedFaqOnly: true,
      similarityThreshold: 0.65,
      ttlSeconds: 60,
      knowledgeRevision: "kb-v1",
      embeddingModelRevision: embedder.modelRevision,
      revision: 1,
      updatedByLogin: "system-seed",
      updatedAtIso: new Date(fakeNowMs).toISOString(),
    },
  ]);

  // Seed server-managed approved FAQ canonical answers (M07.1 trust requirement!).
  await cacheStore.upsertApprovedFaq({
    id: "faq_refund_window_a",
    teamId: "team_a",
    environment: "sandbox",
    routeKey: "faq",
    locale: "en",
    intentKey: "refund_window",
    canonicalQuestion: "How long do I have to request a refund?",
    canonicalAnswer: "You have 7 days from delivery (UTC) to request a refund for damaged items.",
    knowledgeRevision: "kb-v1",
    actorLogin: "system-seed",
  });
  await cacheStore.upsertApprovedFaq({
    id: "faq_refund_window_b",
    teamId: "team_b",
    environment: "sandbox",
    routeKey: "faq",
    locale: "en",
    intentKey: "refund_window",
    canonicalQuestion: "How long do I have to request a refund?",
    canonicalAnswer: "You have 7 days from delivery (UTC) to request a refund for damaged items.",
    knowledgeRevision: "kb-v1",
    actorLogin: "system-seed",
  });

  const ledger = createMemoryBudgetLedger(clock, [
    { id: "pr_07", provider: "openai", model: "gpt-4o-sim", promptMicroInrPer1k: 2000, completionMicroInrPer1k: 4000, fxRevision: "fx-07" },
  ]);
  const traceStore = createMemoryTraceStore();
  const traces = [];
  const traceBuffer = new NonBlockingTraceBuffer({
    capacity: 256,
    publisher: {
      publish: async (ev) => {
        if (ev.schemaVersion === 2) traces.push(ev);
        await traceStore.upsertTraceEvent(ev);
      },
    },
  });

  const teamAdminStore = createMemoryTeamAdminStore({
    pepper: PEPPER,
    initialTeams: [
      { id: "team_a", slug: "support", name: "Support", environment: "sandbox", ownerUserId: "u_op", ownerLogin: "ops-lead", ownerDisplayName: "Ops", isEvalTeam: false, expiresAtIso: null, defaultProvider: "openai", defaultModel: "gpt-4o-sim", policy: "default", allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }], ceilingMicroInr: 10_000_000, ceilingTokenBudget: 500_000, budgetMicroInr: 10_000_000, tokenBudget: 500_000, rpmLimit: 500, blockedTopics: [], version: 1 },
      { id: "team_b", slug: "orders", name: "Orders", environment: "sandbox", ownerUserId: "u_op", ownerLogin: "ops-lead", ownerDisplayName: "Ops", isEvalTeam: false, expiresAtIso: null, defaultProvider: "openai", defaultModel: "gpt-4o-sim", policy: "default", allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }], ceilingMicroInr: 10_000_000, ceilingTokenBudget: 500_000, budgetMicroInr: 10_000_000, tokenBudget: 500_000, rpmLimit: 500, blockedTopics: [], version: 1 },
    ],
    getLedgerReading: async (teamId, periodKey) => {
      const s = await ledger.getSummary(teamId, periodKey);
      return { settledMicroInr: s.spentMicroInr, reservedMicroInr: s.reservedMicroInr, pendingHoldMicroInr: 0, spentTokens: s.spentTokens, reservedTokens: s.reservedTokens, pendingHoldTokens: 0, hasUnpricedActivity: false, ledgerAvailable: true };
    },
  });
  const routingStudioStore = createMemoryRoutingStudioStore({
    initialRoutes: [
      { teamId: "team_a", teamSlug: "support", teamName: "Support", environment: "sandbox", routeKey: "faq", policy: "default", deployments: [{ provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } }] },
      { teamId: "team_b", teamSlug: "orders", teamName: "Orders", environment: "sandbox", routeKey: "faq", policy: "default", deployments: [{ provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } }] },
    ],
  });

  const keyA = await teamAdminStore.issueKey({ slug: "support", label: "faq-a", rpmLimit: 500, actor: { userId: "u_op", login: "ops-lead", isPlatformOperator: true } });
  const keyB = await teamAdminStore.issueKey({ slug: "orders", label: "faq-b", rpmLimit: 500, actor: { userId: "u_op", login: "ops-lead", isPlatformOperator: true } });

  let routeRevOverride = 1;
  const gateway = buildGatewayServer({
    authenticator: { authenticate: (k) => teamAdminStore.authenticateKey(k) },
    adapters: { openai: createOpenAiAdapter({ apiKey: "syn", baseUrl: `http://127.0.0.1:${openaiPort}/v1` }) },
    traceBuffer,
    rateLimiter: createMemoryRateLimiter(clock),
    budgetLedger: ledger,
    semanticCacheStore: cacheStore,
    embeddingClient: embedder,
    approvedFaqRoutes: ["faq"],
    routeSnapshotProvider: async (tid, rk) => {
      const snap = await routingStudioStore.getActiveRouteSnapshot(tid, rk);
      return snap ? { ...snap, version: routeRevOverride } : null;
    },
    clock,
  });

  const seededUsers = [
    { userId: "u_op", login: "ops-lead", displayName: "Platform Operator", globalRole: "platform_operator", memberships: [] },
  ];
  const controlPlane = buildControlPlaneServer({
    store: traceStore,
    overviewStore: createMemoryOverviewStore(() => ({ teams: [{ id: "team_a", slug: "support", name: "Support", environment: "sandbox" }], events: traces, ledgerUsage: [], pendingHolds: [], droppedEventCount: 0 })),
    teamAdminStore,
    routingStudioStore,
    semanticCacheStore: cacheStore,
    sessionStore: createMemorySessionStore({ environment: "Sandbox", isSimulated: true, users: seededUsers }),
    listAllTeams: () => teamAdminStore.listAllTeamRecords(),
    simulationAuthEnabled: true,
    simulationPersonas: [{ id: "operator", label: "Platform Operator", description: "Full access", user: seededUsers[0] }],
    environmentLabel: "Sandbox",
    isSimulated: true,
    isProduction: false,
  });

  await gateway.listen({ host: "127.0.0.1", port: serveMode ? 3001 : 0 });
  await controlPlane.listen({ host: "127.0.0.1", port: serveMode ? 3002 : 0 });

  if (serveMode) {
    console.log("Veyra 07 SIM running: gateway=:3001 control-plane=:3002 (SIMULATION ONLY). Start UI: pnpm dev:live -> /routes/support/faq");
    return;
  }

  try {
    const ask = (key, body) =>
      gateway.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${key}`, "x-tomato-route": "faq" },
        payload: { model: "gpt-4o-sim", temperature: 0, ...body },
      });

    // 1. Cold FAQ miss
    const r1 = await ask(keyA.secret, { messages: [{ role: "user", content: "How long do I have to request a refund?" }] });
    assert.equal(r1.statusCode, 200);
    assert.equal(providerHits, 1);

    // 2. Paraphrase hit (0 provider call, cosine similarity printed)
    const r2 = await ask(keyA.secret, { messages: [{ role: "user", content: "Within how much time can I ask for a refund?" }] });
    assert.equal(r2.headers["x-veyra-cache"], "hit");
    assert.equal(providerHits, 1);
    const hitSim = r2.headers["x-veyra-cache-similarity"];

    // 3. Opposite intent rejected by safety guard (non-personalized phrasing so it reaches pair guard!)
    const r3 = await ask(keyA.secret, { messages: [{ role: "user", content: "How long do I have to cancel a refund request?" }] });
    assert.equal(r3.headers["x-veyra-cache"], "miss");
    assert.equal(providerHits, 2);

    // 4. Personalized order bypassed
    const r4 = await ask(keyA.secret, { messages: [{ role: "user", content: "Check my order ORD-3490 refund status" }] });
    assert.equal(r4.headers["x-veyra-cache"], "bypassed_ineligible");
    assert.equal(providerHits, 3);

    // 5. Cross-team isolation
    const r5 = await ask(keyB.secret, { messages: [{ role: "user", content: "How long do I have to request a refund?" }] });
    assert.equal(r5.headers["x-veyra-cache"], "miss");
    assert.equal(providerHits, 4);

    // 6. SSE streaming hit from cache
    const r6 = await ask(keyA.secret, { stream: true, messages: [{ role: "user", content: "Within how much time can I ask for a refund?" }] });
    assert.equal(r6.headers["x-veyra-cache"], "hit");
    assert.ok(r6.body.includes("data: [DONE]"));
    assert.equal(providerHits, 4);

    // 7. Route revision invalidation
    routeRevOverride = 2;
    const r7 = await ask(keyA.secret, { messages: [{ role: "user", content: "How long do I have to request a refund?" }] });
    assert.equal(r7.headers["x-veyra-cache"], "miss");
    assert.equal(providerHits, 5);

    // 8. TTL expiry
    fakeNowMs += 120_000;
    const r8 = await ask(keyA.secret, { messages: [{ role: "user", content: "How long do I have to request a refund?" }] });
    assert.equal(r8.headers["x-veyra-cache"], "miss");
    assert.equal(providerHits, 6);

    // 9. Embedder outage degrades gracefully
    failEmbed = true;
    const r9 = await ask(keyA.secret, { messages: [{ role: "user", content: "How long do I have to request a refund?" }] });
    assert.equal(r9.statusCode, 200);
    assert.equal(r9.headers["x-veyra-cache"], "cache_unavailable");
    assert.equal(providerHits, 7);

    // 10. Labeled calibration & held-out semantic quality summary (explicitly labeled simulated if fake!)
    const evalPairs = async (pairs) => {
      let tp = 0; let fp = 0; let fn = 0; let tn = 0;
      for (const p of pairs) {
        failEmbed = false;
        const e1 = await embedder.embed(p.cachedQuery);
        const e2 = await embedder.embed(p.query);
        const sim = cosineSimilarity(e1.vector, e2.vector);
        const safe = evaluatePairSafety(p.query, p.cachedQuery).safe;
        const predHit = sim >= 0.65 && safe;
        if (predHit && p.expectedHit) tp += 1;
        else if (predHit && !p.expectedHit) fp += 1;
        else if (!predHit && p.expectedHit) fn += 1;
        else tn += 1;
      }
      return { tp, fp, fn, tn, precision: tp + fp > 0 ? tp / (tp + fp) : null };
    };
    const cal = await evalPairs(SEMANTIC_CACHE_CALIBRATION_PAIRS);
    const held = await evalPairs(SEMANTIC_CACHE_HELD_OUT_PAIRS);

    await traceBuffer.flush();
    console.log(
      `SIM 07 PASSED (${useRealEmbedder ? "REAL LOCAL MINILM EMBEDDER" : "DETERMINISTIC TEST EMBEDDER — NOT REAL MINILM QUALITY"})`,
    );
    console.log(`  Paraphrase hit cosine=${hitSim} | providerHits=${providerHits} | traces=${traces.length}`);
    console.log(`  Calibration (n=${SEMANTIC_CACHE_CALIBRATION_PAIRS.length}): TP=${cal.tp} FP=${cal.fp} FN=${cal.fn} TN=${cal.tn}`);
    console.log(`  Held-out    (n=${SEMANTIC_CACHE_HELD_OUT_PAIRS.length}): TP=${held.tp} FP=${held.fp} FN=${held.fn} TN=${held.tn}`);
  } finally {
    await gateway.close();
    await controlPlane.close();
    await new Promise((r) => openaiUp.close(r));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
