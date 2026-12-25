import { describe, expect, it } from "vitest";
import { PINNED_EMBEDDING_DIMENSIONS } from "@veyra/contracts";
import { buildEmbedderServer, type EmbeddingEngine } from "./server.js";

function unitVec(seed: number): number[] {
  const v = new Array<number>(PINNED_EMBEDDING_DIMENSIONS).fill(0);
  v[seed % PINNED_EMBEDDING_DIMENSIONS] = 1;
  return v;
}

describe("Milestone 07.1: local embedder server bounds, readiness & identity", () => {
  it("exposes /healthz and /readyz, validates input bounds, rejects mismatched revision and invalid vectors", async () => {
    let ready = false;
    let badVec = false;
    const engine: EmbeddingEngine = {
      modelId: "test-minilm",
      modelRevision: "test-minilm@sha256abc",
      dimensions: PINNED_EMBEDDING_DIMENSIONS,
      isReady: () => ready,
      embed: () => Promise.resolve(badVec ? [0, 0, 0] : unitVec(3)),
    };
    const app = buildEmbedderServer({ engine, maxConcurrency: 1, maxQueue: 1 });

    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
    ready = true;
    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);

    // Oversized input rejected -> 400
    const tooBig = await app.inject({
      method: "POST",
      url: "/embed",
      payload: { text: "a".repeat(5000) },
    });
    expect(tooBig.statusCode).toBe(400);

    // Mismatched revision rejected -> 409
    const badRev = await app.inject({
      method: "POST",
      url: "/embed",
      payload: { text: "hello", model_revision: "wrong@rev" },
    });
    expect(badRev.statusCode).toBe(409);

    // Valid vector returns normalized 384-dim array
    const ok = await app.inject({
      method: "POST",
      url: "/embed",
      payload: { text: "How long do I have to request a refund?" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ vector: number[] }>().vector.length).toBe(PINNED_EMBEDDING_DIMENSIONS);

    // Invalid dimensionality fails cleanly -> 500
    badVec = true;
    const bad = await app.inject({
      method: "POST",
      url: "/embed",
      payload: { text: "hello" },
    });
    expect(bad.statusCode).toBe(500);

    await app.close();
  });
});
