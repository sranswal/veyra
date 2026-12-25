import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import {
  evaluateCacheEligibility,
  evaluatePairSafety,
  type TraceEventV2,
} from "@veyra/contracts";
import { createMemorySemanticCacheStore } from "@veyra/db";
import { createOpenAiAdapter } from "@veyra/provider-adapters";
import { createMemoryBudgetLedger } from "./accounting.js";
import { createDeterministicTestEmbedder } from "./embedder.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

describe("Milestone 07: semantic cache safety, isolation, expiry, streaming, and outage fallback", () => {
  it("enforces strict eligibility rules and pair-level safety guards", () => {
    const enabledCfg = {
      teamId: "t1",
      environment: "sandbox" as const,
      routeKey: "faq",
      enabled: true,
      approvedFaqOnly: true,
      similarityThreshold: 0.72,
      ttlSeconds: 60,
      knowledgeRevision: "kb-v1",
      embeddingModelRevision: "test",
      revision: 1,
      updatedByLogin: "ops",
      updatedAtIso: new Date().toISOString(),
    };

    expect(
      evaluateCacheEligibility({
        config: { ...enabledCfg, enabled: false },
        routeKey: "faq",
        userMessage: "How long do I have to request a refund?",
        totalMessages: 1,
        userMessageCount: 1,
        hasTools: false,
        hasJsonSchema: false,
        hasRedactions: false,
        evalPinModel: false,
        chaosActive: false,
        temperature: 0,
        isApprovedFaqRoute: true,
      }).eligible,
    ).toBe(false);

    expect(
      evaluateCacheEligibility({
        config: enabledCfg,
        routeKey: "faq",
        userMessage: "Please refund my order ORD-3490 right now.",
        totalMessages: 1,
        userMessageCount: 1,
        hasTools: false,
        hasJsonSchema: false,
        hasRedactions: false,
        evalPinModel: false,
        chaosActive: false,
        temperature: 0,
        isApprovedFaqRoute: true,
      }).eligible,
    ).toBe(false);

    // Safety guards reject opposite intent, negation, numeric, currency & language conflicts!
    expect(evaluatePairSafety("How do I cancel my refund?", "How long do I have to request a refund?").safe).toBe(false);
    expect(evaluatePairSafety("Why can I not get a refund?", "Can I get a refund?").safe).toBe(false);
    expect(evaluatePairSafety("Refund within 14 days?", "Refund within 7 days?").safe).toBe(false);
    expect(evaluatePairSafety("Minimum $199 order?", "Minimum ₹199 order?").safe).toBe(false);
    expect(evaluatePairSafety("रिफंड की समय सीमा क्या है?", "How long do I have to request a refund?").safe).toBe(false);
    expect(evaluatePairSafety("Within how many days can I ask for a refund?", "How long do I have to request a refund?").safe).toBe(true);
  });

  it("serves paraphrase hit (JSON + SSE) with zero provider attempts, isolates teams, expires, and degrades safely on outage", async () => {
    let providerHits = 0;
    let fakeNowMs = Date.parse("2026-12-25T00:00:00Z");
    const clock = {
      now: () => fakeNowMs,
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 5))),
      random: () => 0.5,
    };

    const up = createServer((_req, res) => {
      providerHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `up_${providerHits}`,
          model: "gpt-4o-sim",
          choices: [{ index: 0, message: { role: "assistant", content: "You have 7 days from delivery to request a refund." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
        }),
      );
    });
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", () => r()));
    const upPort = (up.address() as { port: number }).port;

    let failEmbed = false;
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
        embeddingModelRevision: "Xenova/paraphrase-multilingual-MiniLM-L12-v2@rev1-test-fake",
        revision: 1,
        updatedByLogin: "ops",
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
        embeddingModelRevision: "Xenova/paraphrase-multilingual-MiniLM-L12-v2@rev1-test-fake",
        revision: 1,
        updatedByLogin: "ops",
        updatedAtIso: new Date(fakeNowMs).toISOString(),
      },
    ]);
    await cacheStore.upsertApprovedFaq({
      id: "faq_a1",
      teamId: "team_a",
      environment: "sandbox",
      routeKey: "faq",
      locale: "en",
      intentKey: "refund_window",
      canonicalQuestion: "How long do I have to request a refund?",
      canonicalAnswer: "You have 7 days from delivery to request a refund.",
      knowledgeRevision: "kb-v1",
      actorLogin: "ops",
    });
    await cacheStore.upsertApprovedFaq({
      id: "faq_b1",
      teamId: "team_b",
      environment: "sandbox",
      routeKey: "faq",
      locale: "en",
      intentKey: "refund_window",
      canonicalQuestion: "How long do I have to request a refund?",
      canonicalAnswer: "You have 7 days from delivery to request a refund.",
      knowledgeRevision: "kb-v1",
      actorLogin: "ops",
    });
    const embedder = createDeterministicTestEmbedder({ shouldFail: () => failEmbed });
    const traces: TraceEventV2[] = [];
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 64,
      publisher: {
        publish: (ev) => {
          if (ev.schemaVersion === 2) traces.push(ev);
          return Promise.resolve();
        },
      },
    });
    const ledger = createMemoryBudgetLedger(clock, [
      { id: "p1", provider: "openai", model: "gpt-4o-sim", promptMicroInrPer1k: 1000, completionMicroInrPer1k: 2000, fxRevision: "fx1" },
    ]);

    const gw = buildGatewayServer({
      authenticator: {
        authenticate: (k) => {
          if (k === "vk_team_a_key_012345") {
            return Promise.resolve({
              keyId: "k_a",
              teamId: "team_a",
              teamSlug: "a",
              teamName: "A",
              environment: "sandbox",
              defaultProvider: "openai",
              defaultModel: "gpt-4o-sim",
              allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
            });
          }
          if (k === "vk_team_b_key_012345") {
            return Promise.resolve({
              keyId: "k_b",
              teamId: "team_b",
              teamSlug: "b",
              teamName: "B",
              environment: "sandbox",
              defaultProvider: "openai",
              defaultModel: "gpt-4o-sim",
              allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
            });
          }
          return Promise.resolve(null);
        },
      },
      adapters: { openai: createOpenAiAdapter({ apiKey: "syn", baseUrl: `http://127.0.0.1:${upPort}/v1` }) },
      traceBuffer,
      budgetLedger: ledger,
      semanticCacheStore: cacheStore,
      embeddingClient: embedder,
      approvedFaqRoutes: ["faq"],
      routeSnapshotProvider: (_tid, rk) =>
        Promise.resolve({
          routeKey: rk,
          version: 1,
          policy: "default",
          deployments: [{ provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } }],
        }),
      clock,
    });

    // 1. Cold miss -> hits upstream (providerHits=1)
    const r1 = await gw.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_team_a_key_012345", "x-tomato-route": "faq" },
      payload: { model: "gpt-4o-sim", temperature: 0, messages: [{ role: "user", content: "How long do I have to request a refund?" }] },
    });
    expect(r1.statusCode).toBe(200);
    expect(providerHits).toBe(1);

    // 2. Warm paraphrase hit -> ZERO extra provider call & fresh requestId!
    const r2 = await gw.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_team_a_key_012345", "x-tomato-route": "faq" },
      payload: { model: "gpt-4o-sim", temperature: 0, messages: [{ role: "user", content: "Within how much time can I ask for a refund?" }] },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.headers["x-veyra-cache"]).toBe("hit");
    expect(providerHits).toBe(1);

    // 3. SSE streaming hit preserves valid framing with zero provider hit!
    const rSse = await gw.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_team_a_key_012345", "x-tomato-route": "faq" },
      payload: { model: "gpt-4o-sim", stream: true, temperature: 0, messages: [{ role: "user", content: "Within how much time can I ask for a refund?" }] },
    });
    expect(rSse.statusCode).toBe(200);
    expect(rSse.body).toContain("data: [DONE]");
    expect(providerHits).toBe(1);

    // 4. Cross-team isolation: Team B MUST miss!
    const rB = await gw.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_team_b_key_012345", "x-tomato-route": "faq" },
      payload: { model: "gpt-4o-sim", temperature: 0, messages: [{ role: "user", content: "How long do I have to request a refund?" }] },
    });
    expect(rB.statusCode).toBe(200);
    expect(providerHits).toBe(2);

    // 5. Embedder outage degrades gracefully -> cache_unavailable, still serves 200!
    failEmbed = true;
    const rOutage = await gw.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_team_a_key_012345", "x-tomato-route": "faq" },
      payload: { model: "gpt-4o-sim", temperature: 0, messages: [{ role: "user", content: "How long do I have to request a refund?" }] },
    });
    expect(rOutage.statusCode).toBe(200);
    expect(providerHits).toBe(3);

    // 6. TTL expiry causes a fresh miss!
    failEmbed = false;
    fakeNowMs += 120_000;
    const rExp = await gw.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vk_team_a_key_012345", "x-tomato-route": "faq" },
      payload: { model: "gpt-4o-sim", temperature: 0, messages: [{ role: "user", content: "How long do I have to request a refund?" }] },
    });
    expect(rExp.statusCode).toBe(200);
    expect(providerHits).toBe(4);

    await traceBuffer.flush();
    expect(traces.some((t) => t.cacheDecision === "hit" && t.attempts.length === 0 && t.costMicroInr === 0)).toBe(true);
    expect(traces.some((t) => t.cacheDecision === "cache_unavailable")).toBe(true);

    await gw.close();
    await new Promise<void>((r) => up.close(() => r()));
  });
});
