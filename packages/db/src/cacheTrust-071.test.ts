import { describe, expect, it } from "vitest";
import { computeCacheMetrics, createMemorySemanticCacheStore } from "./index.js";

describe("Milestone 07.1: Overview cache hit-rate math & FAQ trust invariants", () => {
  it("computes exact hit rate 40% (2/5) and null for zero eligible lookups", () => {
    const stats = computeCacheMetrics([
      { cacheDecision: "hit" },
      { cacheDecision: "hit" },
      { cacheDecision: "miss" },
      { cacheDecision: "miss" },
      { cacheDecision: "miss" },
      { cacheDecision: "bypassed_tool_call" },
      { cacheDecision: "bypassed_pii" },
      { cacheDecision: "bypassed_disabled" },
      { cacheDecision: "bypassed_ineligible" },
      { cacheDecision: "cache_unavailable" },
    ]);
    expect(stats.hits).toBe(2);
    expect(stats.misses).toBe(3);
    expect(stats.eligibleLookups).toBe(5);
    expect(stats.hitRate).toBeCloseTo(0.4, 6);
    expect(stats.bypassedCount).toBe(4);
    expect(stats.unavailableCount).toBe(1);
    expect(stats.providerCallsAvoided).toBe(2);

    const empty = computeCacheMetrics([{ cacheDecision: "bypassed_disabled" }]);
    expect(empty.eligibleLookups).toBe(0);
    expect(empty.hitRate).toBeNull();
  });

  it("refuses unapproved answers, revoked FAQs, and concurrent stale config-revision writes", async () => {
    const store = createMemorySemanticCacheStore([
      {
        teamId: "t1",
        environment: "sandbox",
        routeKey: "faq",
        enabled: true,
        approvedFaqOnly: true,
        similarityThreshold: 0.8,
        ttlSeconds: 60,
        knowledgeRevision: "kb-v1",
        embeddingModelRevision: "m1",
        revision: 1,
        updatedByLogin: "ops",
        updatedAtIso: new Date().toISOString(),
      },
    ]);

    const part = {
      teamId: "t1",
      environment: "sandbox" as const,
      routeKey: "faq",
      routeVersion: 1,
      promptName: "",
      promptVersion: 0,
      promptDigest: "",
      knowledgeRevision: "kb-v1",
      embeddingModelRevision: "m1",
      locale: "en" as const,
      modelKey: "gpt-4o-sim",
      generationParamsDigest: "gp",
      effectiveContextDigest: "ec",
    };

    // Unapproved answer (missing approvedFaqId) MUST return null!
    expect(
      await store.store({
        partition: part,
        approvedSourceRevision: "unapproved",
        sanitizedQuestion: "How long do I have to request a refund?",
        approvedAnswer: "Wrong hallucinated answer: 99 days!",
        responseModel: "gpt-4o-sim",
        embedding: [1, 0, 0],
        createdAtMs: 1000,
        expiresAtMs: 61_000,
      }),
    ).toBeNull();

    const faq = await store.upsertApprovedFaq({
      id: "faq_ok",
      teamId: "t1",
      environment: "sandbox",
      routeKey: "faq",
      locale: "en",
      intentKey: "refund_window",
      canonicalQuestion: "How long do I have to request a refund?",
      canonicalAnswer: "You have 7 days from delivery.",
      knowledgeRevision: "kb-v1",
      actorLogin: "ops",
    });

    // Advance config revision -> stale write with configRevision=1 MUST be rejected!
    await store.upsertConfig({
      teamId: "t1",
      environment: "sandbox",
      routeKey: "faq",
      enabled: true,
      similarityThreshold: 0.85,
      ttlSeconds: 60,
      knowledgeRevision: "kb-v1",
      actorLogin: "ops",
    });
    expect(
      await store.store({
        partition: part,
        approvedFaqId: faq.id,
        configRevision: 1,
        approvedSourceRevision: "r1",
        sanitizedQuestion: "How long do I have to request a refund?",
        approvedAnswer: faq.canonicalAnswer,
        responseModel: "gpt-4o-sim",
        embedding: [1, 0, 0],
        createdAtMs: 1000,
        expiresAtMs: 61_000,
      }),
    ).toBeNull();

    // Current revision succeeds -> then revoke source FAQ -> lookup MUST reject with source_revoked!
    const stored = await store.store({
      partition: part,
      approvedFaqId: faq.id,
      configRevision: 2,
      approvedSourceRevision: "r2",
      sanitizedQuestion: "How long do I have to request a refund?",
      approvedAnswer: faq.canonicalAnswer,
      responseModel: "gpt-4o-sim",
      embedding: [1, 0, 0],
      createdAtMs: 1000,
      expiresAtMs: 61_000,
    });
    expect(stored).not.toBeNull();

    await store.revokeApprovedFaq({ teamId: "t1", faqId: faq.id, nowMs: 2000 });
    const afterRevoke = await store.lookup({
      partition: part,
      question: "How long do I have to request a refund?",
      embedding: [1, 0, 0],
      threshold: 0.8,
      nowMs: 3000,
    });
    expect(afterRevoke.outcome).toBe("miss");
  });
});
