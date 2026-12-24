import { Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";

export interface EvalJobPayload {
  runId: string;
  teamId: string;
}

export interface EvalJobQueue {
  readonly kind: "memory" | "bullmq";
  enqueue(payload: EvalJobPayload): Promise<{ jobId: string; deduplicated: boolean }>;
  cancel(runId: string): Promise<void>;
  isCancelled(runId: string): boolean | Promise<boolean>;
  close?(): Promise<void>;
}

export const EVAL_QUEUE_NAME = "veyra-eval-runs";
const CANCEL_KEY_PREFIX = "veyra:eval:cancel:";
const CANCEL_TTL_SECONDS = 86_400;

/**
 * Deterministic in-memory evaluation job queue for Docker-independent testing & sim:06.
 * Deduplicates by runId so duplicate enqueues never run the same evaluation twice.
 */
export function createMemoryEvalJobQueue(
  onProcess: (payload: EvalJobPayload) => Promise<void>,
): EvalJobQueue & { drain(): Promise<void> } {
  const activeRunIds = new Set<string>();
  const cancelledRunIds = new Set<string>();
  const pending: Promise<void>[] = [];

  return {
    kind: "memory",
    enqueue(payload) {
      if (activeRunIds.has(payload.runId)) {
        return Promise.resolve({ jobId: `mem_${payload.runId}`, deduplicated: true });
      }
      activeRunIds.add(payload.runId);
      cancelledRunIds.delete(payload.runId);
      const task = onProcess(payload).finally(() => {
        activeRunIds.delete(payload.runId);
      });
      pending.push(task);
      return Promise.resolve({ jobId: `mem_${payload.runId}`, deduplicated: false });
    },
    cancel(runId) {
      cancelledRunIds.add(runId);
      return Promise.resolve();
    },
    isCancelled(runId) {
      return cancelledRunIds.has(runId);
    },
    async drain() {
      await Promise.allSettled(pending.splice(0, pending.length));
    },
    close() {
      return Promise.resolve();
    },
  };
}

export interface BullMqQueueOptions {
  redisUrl?: string;
  connection?: Redis;
  queueName?: string;
}

/**
 * Production BullMQ Redis-backed evaluation producer.
 * Deduplicates jobs by jobId=runId and persists cross-process cancellation flags in Redis.
 */
export function createBullMqEvalJobQueue(options: BullMqQueueOptions): EvalJobQueue {
  const ownsConn = !options.connection;
  const redis =
    options.connection ??
    new Redis(
      options.redisUrl ??
        (() => {
          throw new Error("redisUrl or connection is required for BullMQ eval queue.");
        })(),
      { maxRetriesPerRequest: null },
    );
  const queue = new Queue<EvalJobPayload, void, "eval-run">(
    options.queueName ?? EVAL_QUEUE_NAME,
    { connection: redis },
  );

  return {
    kind: "bullmq",
    async enqueue(payload) {
      const existing = await queue.getJob(payload.runId);
      if (existing) {
        const state = await existing.getState();
        if (state === "active" || state === "waiting" || state === "delayed") {
          return { jobId: payload.runId, deduplicated: true };
        }
      }
      await redis.del(`${CANCEL_KEY_PREFIX}${payload.runId}`);
      await queue.add("eval-run", payload, {
        jobId: payload.runId,
        removeOnComplete: { age: 86_400, count: 500 },
        removeOnFail: { age: 604_800, count: 500 },
        attempts: 2,
        backoff: { type: "exponential", delay: 2000 },
      });
      return { jobId: payload.runId, deduplicated: false };
    },
    async cancel(runId) {
      await redis.set(
        `${CANCEL_KEY_PREFIX}${runId}`,
        "1",
        "EX",
        CANCEL_TTL_SECONDS,
      );
      const job = await queue.getJob(runId);
      if (job) {
        const state = await job.getState();
        if (state === "waiting" || state === "delayed") {
          await job.remove();
        }
      }
    },
    async isCancelled(runId) {
      const v = await redis.get(`${CANCEL_KEY_PREFIX}${runId}`);
      return v === "1";
    },
    async close() {
      await queue.close();
      if (ownsConn) await redis.quit();
    },
  };
}

export interface BullMqWorkerOptions {
  redisUrl?: string;
  connection?: Redis;
  queueName?: string;
  concurrency?: number;
  processor: (
    payload: EvalJobPayload,
    ctx: { isCancelled: () => Promise<boolean> },
  ) => Promise<void>;
}

/**
 * Production BullMQ worker consuming evaluation runs with bounded concurrency,
 * cross-process cancellation checks, and graceful shutdown.
 */
export function createBullMqEvalWorker(options: BullMqWorkerOptions): {
  worker: Worker<EvalJobPayload, void, "eval-run">;
  close: () => Promise<void>;
} {
  const ownsConn = !options.connection;
  const redis =
    options.connection ??
    new Redis(
      options.redisUrl ??
        (() => {
          throw new Error("redisUrl or connection is required for BullMQ eval worker.");
        })(),
      { maxRetriesPerRequest: null },
    );
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 2));

  const worker = new Worker<EvalJobPayload, void, "eval-run">(
    options.queueName ?? EVAL_QUEUE_NAME,
    async (job: Job<EvalJobPayload, void, "eval-run">) => {
      const isCancelled = async () => {
        const v = await redis.get(`${CANCEL_KEY_PREFIX}${job.data.runId}`);
        return v === "1";
      };
      await options.processor(job.data, { isCancelled });
    },
    {
      connection: redis,
      concurrency,
    },
  );

  return {
    worker,
    async close() {
      await worker.close();
      if (ownsConn) await redis.quit();
    },
  };
}
