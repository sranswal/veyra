#!/usr/bin/env node
/**
 * Real local embedding semantic-cache quality gate.
 * Runs the PRODUCTION decision path (eligibility + cosine threshold + pair safety):
 *   1. Calibrates threshold on SEMANTIC_CACHE_CALIBRATION_PAIRS and locks it
 *   2. Evaluates disjoint SEMANTIC_CACHE_HELD_OUT_PAIRS
 *   3. Reports confusion matrices, precision, recall, false hits, rejection reasons,
 *      and p50/p95 embed latency
 *   4. Fails nonzero if model is unavailable/wrong/constant/non-real or if ANY
 *      critical false hit occurs or positive recall is 0!
 */
import {
  PINNED_EMBEDDING_DIMENSIONS,
  SEMANTIC_CACHE_CALIBRATION_PAIRS,
  SEMANTIC_CACHE_HELD_OUT_PAIRS,
  computeNearestRankPercentile,
  cosineSimilarity,
  evaluateCacheEligibility,
  evaluatePairSafety,
} from "../packages/contracts/dist/index.js";
import { createLocalHttpEmbeddingClient } from "../services/gateway/dist/embedder.js";

const embedderUrl = process.env.VEYRA_EMBEDDER_URL;
if (!embedderUrl) {
  console.error(
    "REAL EMBEDDING GATE FAILED: VEYRA_EMBEDDER_URL is not set. " +
      "Start @veyra/embedder with the pinned local MiniLM model artifact. Never substitutes fake vectors.",
  );
  process.exit(1);
}

const EVAL_CFG = {
  teamId: "eval_faq",
  environment: "sandbox",
  routeKey: "faq",
  enabled: true,
  approvedFaqOnly: true,
  similarityThreshold: 0.8,
  ttlSeconds: 300,
  knowledgeRevision: "kb-v1",
  embeddingModelRevision: "local",
  revision: 1,
  updatedByLogin: "verifier",
  updatedAtIso: new Date().toISOString(),
};

function isValidUnitVector(vec) {
  if (!Array.isArray(vec) || vec.length !== PINNED_EMBEDDING_DIMENSIONS) return false;
  let sumSq = 0;
  for (const v of vec) {
    if (typeof v !== "number" || !Number.isFinite(v)) return false;
    sumSq += v * v;
  }
  return Math.abs(Math.sqrt(sumSq) - 1) < 0.02;
}

async function scorePairs(client, pairs, threshold) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const hitLatencies = [];
  const missLatencies = [];
  const rejections = [];

  for (const p of pairs) {
    const elig = evaluateCacheEligibility({
      config: { ...EVAL_CFG, similarityThreshold: threshold },
      routeKey: "faq",
      userMessage: p.query,
      totalMessages: 1,
      userMessageCount: 1,
      hasTools: false,
      hasJsonSchema: false,
      hasRedactions: false,
      evalPinModel: false,
      chaosActive: false,
      temperature: 0,
      isApprovedFaqRoute: true,
    });

    const t0 = performance.now();
    const [a, b] = await Promise.all([client.embed(p.cachedQuery), client.embed(p.query)]);
    const dt = performance.now() - t0;
    if (!a.isLocalRealModel || !b.isLocalRealModel) {
      throw new Error("Non-real embedding result rejected by quality gate.");
    }
    if (!isValidUnitVector(a.vector) || !isValidUnitVector(b.vector)) {
      throw new Error(`Malformed or unnormalized vector for pair ${p.id}.`);
    }

    const sim = cosineSimilarity(a.vector, b.vector);
    const safety = evaluatePairSafety(p.query, p.cachedQuery);
    const predHit = elig.eligible && sim >= threshold && safety.safe;

    if (predHit) hitLatencies.push(dt);
    else missLatencies.push(dt);

    if (!predHit) {
      rejections.push({
        id: p.id,
        category: p.category,
        sim: Number(sim.toFixed(4)),
        reason: !elig.eligible ? elig.reason : !safety.safe ? safety.reason : "below_threshold",
      });
    }

    if (predHit && p.expectedHit) tp += 1;
    else if (predHit && !p.expectedHit) fp += 1;
    else if (!predHit && p.expectedHit) fn += 1;
    else tn += 1;
  }

  return {
    tp,
    fp,
    fn,
    tn,
    precision: tp + fp > 0 ? tp / (tp + fp) : null,
    recall: tp + fn > 0 ? tp / (tp + fn) : null,
    hitP50Ms: computeNearestRankPercentile(hitLatencies, 50),
    hitP95Ms: computeNearestRankPercentile(hitLatencies, 95),
    missP50Ms: computeNearestRankPercentile(missLatencies, 50),
    missP95Ms: computeNearestRankPercentile(missLatencies, 95),
    rejections,
  };
}

async function main() {
  const readyRes = await fetch(`${embedderUrl.replace(/\/+$/, "")}/readyz`);
  if (!readyRes.ok) {
    throw new Error(`Local embedder /readyz returned HTTP ${readyRes.status}.`);
  }
  const client = createLocalHttpEmbeddingClient({ baseUrl: embedderUrl, timeoutMs: 3000 });

  // Reject constant vectors immediately!
  const probeA = await client.embed("How long do I have to request a refund?");
  const probeB = await client.embed("What is the weather in Tokyo tomorrow?");
  if (cosineSimilarity(probeA.vector, probeB.vector) > 0.995) {
    throw new Error("Embedder appears to emit constant/degenerate vectors — rejected.");
  }

  // Calibrate threshold on calibration split (choose highest threshold with zero FP and max TP).
  let lockedThreshold = 0.88;
  let bestTp = -1;
  for (const cand of [0.70, 0.75, 0.80, 0.85, 0.88, 0.92]) {
    const r = await scorePairs(client, SEMANTIC_CACHE_CALIBRATION_PAIRS, cand);
    if (r.fp === 0 && r.tp > bestTp) {
      bestTp = r.tp;
      lockedThreshold = cand;
    }
  }

  const cal = await scorePairs(client, SEMANTIC_CACHE_CALIBRATION_PAIRS, lockedThreshold);
  const held = await scorePairs(client, SEMANTIC_CACHE_HELD_OUT_PAIRS, lockedThreshold);

  console.log(`Locked threshold=${lockedThreshold.toFixed(2)} (calibrated on n=${SEMANTIC_CACHE_CALIBRATION_PAIRS.length})`);
  console.log(`Calibration: TP=${cal.tp} FP=${cal.fp} FN=${cal.fn} TN=${cal.tn} precision=${cal.precision ?? "n/a"} recall=${cal.recall ?? "n/a"}`);
  console.log(`Held-out:    TP=${held.tp} FP=${held.fp} FN=${held.fn} TN=${held.tn} precision=${held.precision ?? "n/a"} recall=${held.recall ?? "n/a"}`);
  console.log(`Held-out latency (ms): hit p50=${held.hitP50Ms ?? "n/a"} p95=${held.hitP95Ms ?? "n/a"} | miss p50=${held.missP50Ms ?? "n/a"} p95=${held.missP95Ms ?? "n/a"}`);
  for (const rej of held.rejections) {
    console.log(`  rejected ${rej.id} [${rej.category}] sim=${rej.sim} -> ${rej.reason}`);
  }

  if (held.fp > 0) {
    throw new Error(`QUALITY GATE FAILED: ${held.fp} false hit(s) on held-out set.`);
  }
  if (held.tp === 0) {
    throw new Error("QUALITY GATE FAILED: zero positive matches on held-out set.");
  }
  console.log("REAL EMBEDDING SEMANTIC QUALITY GATE PASSED.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
