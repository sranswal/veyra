import {
  PINNED_EMBEDDING_DIMENSIONS,
  PINNED_EMBEDDING_MODEL_ID,
  normalizeVector,
} from "@veyra/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";

export const PINNED_MODEL_COMMIT_SHA = "754f9c2817f6a773c25f9177d4932215620c99d9";
export const MAX_EMBED_INPUT_CHARS = 4096;

export interface EmbeddingEngine {
  readonly modelId: string;
  readonly modelRevision: string;
  readonly dimensions: number;
  readonly isReady: () => boolean;
  embed(text: string): Promise<number[]>;
  close?(): Promise<void>;
}

const embedRequestSchema = z.object({
  text: z.string().min(1).max(MAX_EMBED_INPUT_CHARS),
  model_revision: z.string().optional(),
});

export interface EmbedderServerOptions {
  engine: EmbeddingEngine;
  maxConcurrency?: number;
  maxQueue?: number;
  requestTimeoutMs?: number;
}

function assertValidNormalizedVector(vec: readonly number[], expectedDims: number): number[] {
  if (vec.length !== expectedDims) {
    throw new Error(`Invalid embedding dimensionality: expected ${expectedDims}, got ${vec.length}.`);
  }
  let sumSq = 0;
  for (const v of vec) {
    if (!Number.isFinite(v)) {
      throw new Error("Embedding vector contains non-finite values.");
    }
    sumSq += v * v;
  }
  if (sumSq <= 0) {
    throw new Error("Embedding vector has zero norm.");
  }
  return normalizeVector(vec);
}

export function buildEmbedderServer(options: EmbedderServerOptions): FastifyInstance {
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
  const maxQueue = Math.max(1, options.maxQueue ?? 32);
  const requestTimeoutMs = Math.max(100, options.requestTimeoutMs ?? 3000);

  let active = 0;
  let queued = 0;
  const waiters: Array<() => void> = [];

  const acquireSlot = async (): Promise<void> => {
    if (active < maxConcurrency) {
      active += 1;
      return;
    }
    if (queued >= maxQueue) {
      throw new Error("queue_full");
    }
    queued += 1;
    await new Promise<void>((resolve) => {
      waiters.push(() => {
        queued -= 1;
        active += 1;
        resolve();
      });
    });
  };

  const releaseSlot = () => {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) next();
  };

  const app = Fastify({ logger: false, bodyLimit: 32_768 });

  app.get("/healthz", () => ({
    status: "ok",
    service: "embedder",
    modelId: options.engine.modelId,
    modelRevision: options.engine.modelRevision,
    dimensions: options.engine.dimensions,
    active,
    queued,
  }));

  app.get("/readyz", (_req, reply) => {
    if (!options.engine.isReady()) {
      return reply.code(503).send({
        status: "not_ready",
        modelRevision: options.engine.modelRevision,
      });
    }
    return reply.code(200).send({
      status: "ready",
      modelId: options.engine.modelId,
      modelRevision: options.engine.modelRevision,
      dimensions: options.engine.dimensions,
    });
  });

  app.post("/embed", async (request, reply) => {
    if (!options.engine.isReady()) {
      return reply.code(503).send({
        error: { message: "Embedding model is not ready.", code: "model_not_ready" },
      });
    }
    const parsed = embedRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          message: `text must be 1–${MAX_EMBED_INPUT_CHARS} characters.`,
          code: "invalid_embed_request",
        },
      });
    }
    if (
      parsed.data.model_revision &&
      parsed.data.model_revision !== options.engine.modelRevision
    ) {
      return reply.code(409).send({
        error: {
          message: `Model revision mismatch (requested ${parsed.data.model_revision}, loaded ${options.engine.modelRevision}).`,
          code: "model_revision_mismatch",
        },
      });
    }

    try {
      await acquireSlot();
    } catch {
      return reply.code(429).send({
        error: { message: "Embedding queue full; retry shortly.", code: "embedder_overloaded" },
      });
    }

    const timeoutState: { handle: ReturnType<typeof setTimeout> | null } = { handle: null };
    try {
      const vec = await Promise.race([
        options.engine.embed(parsed.data.text),
        new Promise<never>((_resolve, reject) => {
          timeoutState.handle = setTimeout(() => reject(new Error("embed_timeout")), requestTimeoutMs);
        }),
      ]);
      const normalized = assertValidNormalizedVector(vec, options.engine.dimensions);
      return await reply.code(200).send({
        vector: normalized,
        model_id: options.engine.modelId,
        model_revision: options.engine.modelRevision,
        dimensions: options.engine.dimensions,
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.message === "embed_timeout";
      return await reply.code(isTimeout ? 504 : 500).send({
        error: {
          message: isTimeout ? "Embedding timed out." : "Embedding computation failed.",
          code: isTimeout ? "embed_timeout" : "embed_failed",
        },
      });
    } finally {
      if (timeoutState.handle) clearTimeout(timeoutState.handle);
      releaseSlot();
    }
  });

  return app;
}

/**
 * Loads pinned local Transformers.js multilingual MiniLM pipeline strictly from local cache/files.
 * Never sends FAQ questions to any external embedding API!
 */
export async function createTransformersEngine(options?: {
  modelId?: string;
  commitSha?: string;
  cacheDir?: string;
  allowLocalFilesOnly?: boolean;
}): Promise<EmbeddingEngine> {
  const modelId = options?.modelId ?? PINNED_EMBEDDING_MODEL_ID;
  const commitSha = options?.commitSha ?? PINNED_MODEL_COMMIT_SHA;
  const modelRevision = `${modelId}@${commitSha}`;

  // Dynamic import keeps library tests & offline builds independent of native ONNX binaries.
  const modName = "@huggingface/transformers";
  const transformers = (await import(modName)) as {
    env: { allowRemoteModels: boolean; cacheDir: string };
    pipeline: (
      task: string,
      model: string,
      opts: { revision: string; local_files_only: boolean },
    ) => Promise<(text: string, opts: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array }>>;
  };

  if (options?.cacheDir) {
    transformers.env.cacheDir = options.cacheDir;
  }
  const localOnly = options?.allowLocalFilesOnly ?? true;
  if (localOnly) {
    transformers.env.allowRemoteModels = false;
  }

  const extractor = await transformers.pipeline("feature-extraction", modelId, {
    revision: commitSha,
    local_files_only: localOnly,
  });

  let ready = true;
  return {
    modelId,
    modelRevision,
    dimensions: PINNED_EMBEDDING_DIMENSIONS,
    isReady: () => ready,
    async embed(text: string) {
      const output = await extractor(text, { pooling: "mean", normalize: true });
      return assertValidNormalizedVector(Array.from(output.data), PINNED_EMBEDDING_DIMENSIONS);
    },
    close() {
      ready = false;
      return Promise.resolve();
    },
  };
}
