import {
  PINNED_EMBEDDING_DIMENSIONS,
  PINNED_EMBEDDING_MODEL_REVISION,
  normalizeVector,
} from "@veyra/contracts";

export interface EmbeddingResult {
  vector: number[];
  modelRevision: string;
  dimensions: number;
  isLocalRealModel: boolean;
}

export interface EmbeddingClient {
  readonly modelRevision: string;
  readonly dimensions: number;
  readonly isLocalRealModel: boolean;
  embed(text: string, signal?: AbortSignal): Promise<EmbeddingResult>;
}

/**
 * Calls an independent loopback-only local embedding service (Transformers.js
 * multilingual MiniLM). Never sends content to any external API!
 */
export function createLocalHttpEmbeddingClient(options: {
  baseUrl: string;
  modelRevision?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): EmbeddingClient {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/embed`;
  const modelRevision = options.modelRevision ?? PINNED_EMBEDDING_MODEL_REVISION;
  const timeoutMs = options.timeoutMs ?? 800;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    modelRevision,
    dimensions: PINNED_EMBEDDING_DIMENSIONS,
    isLocalRealModel: true,
    async embed(text, signal) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const onParentAbort = () => ctrl.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, model_revision: modelRevision }),
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`Embedder HTTP ${res.status}`);
        const json = (await res.json()) as {
          vector?: unknown;
          model_revision?: string;
        };
        if (!Array.isArray(json.vector) || json.vector.length !== PINNED_EMBEDDING_DIMENSIONS) {
          throw new Error("Embedder returned invalid vector dimensions.");
        }
        const raw = json.vector.map((v) => (typeof v === "number" ? v : 0));
        return {
          vector: normalizeVector(raw),
          modelRevision: json.model_revision ?? modelRevision,
          dimensions: PINNED_EMBEDDING_DIMENSIONS,
          isLocalRealModel: true,
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

/**
 * Deterministic hashed n-gram + concept-synonym test embedder strictly for
 * Docker-independent unit tests and offline sim:07 adapter verification.
 * NEVER presents itself as real Transformers.js MiniLM semantic performance!
 */
export function createDeterministicTestEmbedder(options?: {
  modelRevision?: string;
  shouldFail?: () => boolean;
}): EmbeddingClient {
  const modelRevision = options?.modelRevision ?? `${PINNED_EMBEDDING_MODEL_REVISION}-test-fake`;
  const dims = PINNED_EMBEDDING_DIMENSIONS;

  const SYNONYM_GROUPS: readonly (readonly string[])[] = [
    ["refund", "reimbursement", "money back", "रिफंड"],
    ["window", "days", "long", "time", "allowed", "deadline", "सीमा", "कितने दिन", "समय"],
    ["request", "ask", "claim", "apply", "मांग", "चाहिए"],
    ["cancel", "stop", "withdraw", "रद्द"],
    ["damaged", "broken", "spilled", "खराब"],
    ["eligible", "qualify", "get", "पात्र"],
    ["delivery", "shipping", "fee", "डिलीवरी"],
  ];

  return {
    modelRevision,
    dimensions: dims,
    isLocalRealModel: false,
    embed(text) {
      if (options?.shouldFail?.()) {
        return Promise.reject(new Error("Simulated embedding service outage."));
      }
      const vec = new Array<number>(dims).fill(0);
      const lower = text.toLowerCase();

      // Concept buckets (indices 0..63) so paraphrases map close in cosine space
      // while pair-level safety guards still inspect numbers, polarity, and intent!
      SYNONYM_GROUPS.forEach((group, gIdx) => {
        for (const term of group) {
          if (lower.includes(term)) {
            vec[gIdx] = (vec[gIdx] ?? 0) + 2.0;
          }
        }
      });

      // Character trigram hashes (indices 64..383)
      const cleaned = lower.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
      for (let i = 0; i <= cleaned.length - 3; i += 1) {
        const tri = cleaned.slice(i, i + 3);
        let h = 2166136261;
        for (let j = 0; j < tri.length; j += 1) {
          h ^= tri.charCodeAt(j);
          h = Math.imul(h, 16777619);
        }
        const bucket = 64 + (Math.abs(h) % (dims - 64));
        vec[bucket] = (vec[bucket] ?? 0) + 0.25;
      }

      return Promise.resolve({
        vector: normalizeVector(vec),
        modelRevision,
        dimensions: dims,
        isLocalRealModel: false,
      });
    },
  };
}
