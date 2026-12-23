import { parseAndNormalizeTraceEvent } from "@veyra/contracts";
import type { TraceStore } from "@veyra/db";
import type { Redis } from "ioredis";

export interface StreamEntry {
  id: string;
  payload: string;
}

export interface StreamQueueClient {
  ensureGroup(): Promise<void>;
  readNew(count: number, blockMs: number): Promise<StreamEntry[]>;
  claimStale(minIdleMs: number, count: number): Promise<StreamEntry[]>;
  ack(id: string): Promise<void>;
}

export interface WorkerStats {
  processed: number;
  inserted: number;
  duplicates: number;
  reclaimed: number;
  malformed: number;
  failed: number;
}

function parseRedisFieldList(fields: unknown): string | null {
  if (!Array.isArray(fields)) return null;
  const list: unknown[] = fields;
  for (let i = 0; i < list.length; i += 2) {
    const key = list[i];
    const value = list[i + 1];
    if (key === "event" && typeof value === "string") {
      return value;
    }
  }
  return null;
}

export function createRedisStreamQueue(
  redis: Redis,
  streamKey: string,
  groupName: string,
  consumerName: string,
): StreamQueueClient {
  return {
    async ensureGroup() {
      try {
        await redis.xgroup("CREATE", streamKey, groupName, "0", "MKSTREAM");
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        if (!message.includes("BUSYGROUP")) {
          throw err;
        }
      }
    },

    async readNew(count: number, blockMs: number): Promise<StreamEntry[]> {
      const res = await redis.xreadgroup(
        "GROUP",
        groupName,
        consumerName,
        "COUNT",
        String(count),
        "BLOCK",
        String(blockMs),
        "STREAMS",
        streamKey,
        ">",
      );
      if (!Array.isArray(res)) return [];
      const entries: StreamEntry[] = [];
      for (const streamItem of res) {
        if (!Array.isArray(streamItem) || !Array.isArray(streamItem[1])) continue;
        for (const msg of streamItem[1]) {
          if (!Array.isArray(msg) || typeof msg[0] !== "string") continue;
          const payload = parseRedisFieldList(msg[1]);
          if (payload !== null) {
            entries.push({ id: msg[0], payload });
          }
        }
      }
      return entries;
    },

    async claimStale(minIdleMs: number, count: number): Promise<StreamEntry[]> {
      const rawClaim = (await redis.call(
        "XAUTOCLAIM",
        streamKey,
        groupName,
        consumerName,
        String(minIdleMs),
        "0-0",
        "COUNT",
        String(count),
      ));
      if (!Array.isArray(rawClaim) || !Array.isArray(rawClaim[1])) return [];
      const entries: StreamEntry[] = [];
      for (const msg of rawClaim[1]) {
        if (!Array.isArray(msg) || typeof msg[0] !== "string") continue;
        const payload = parseRedisFieldList(msg[1]);
        if (payload !== null) {
          entries.push({ id: msg[0], payload });
        }
      }
      return entries;
    },

    async ack(id: string) {
      await redis.xack(streamKey, groupName, id);
    },
  };
}

export class TraceWorker {
  private readonly queue: StreamQueueClient;
  private readonly store: TraceStore;
  private readonly stats: WorkerStats = {
    processed: 0,
    inserted: 0,
    duplicates: 0,
    reclaimed: 0,
    malformed: 0,
    failed: 0,
  };

  constructor(options: { queue: StreamQueueClient; store: TraceStore }) {
    this.queue = options.queue;
    this.store = options.store;
  }

  getStats(): WorkerStats {
    return { ...this.stats };
  }

  async init(): Promise<void> {
    await this.queue.ensureGroup();
  }

  async runBatch(options?: {
    batchSize?: number;
    blockMs?: number;
    reclaimIdleMs?: number;
  }): Promise<number> {
    const batchSize = options?.batchSize ?? 25;
    const blockMs = options?.blockMs ?? 1000;
    const reclaimIdleMs = options?.reclaimIdleMs ?? 15_000;

    let handled = 0;

    const reclaimed = await this.queue.claimStale(reclaimIdleMs, batchSize);
    for (const entry of reclaimed) {
      const ok = await this.processEntry(entry);
      if (ok) {
        this.stats.reclaimed += 1;
        handled += 1;
      }
    }

    const fresh = await this.queue.readNew(batchSize, blockMs);
    for (const entry of fresh) {
      const ok = await this.processEntry(entry);
      if (ok) {
        handled += 1;
      }
    }

    return handled;
  }

  /**
   * Processes one stream message idempotently and ACKs ONLY after DB commit succeeds.
   */
  async processEntry(entry: StreamEntry): Promise<boolean> {
    let raw: unknown;
    try {
      raw = JSON.parse(entry.payload);
    } catch {
      this.stats.malformed += 1;
      await this.queue.ack(entry.id);
      return false;
    }

    const event = parseAndNormalizeTraceEvent(raw);
    if (!event) {
      this.stats.malformed += 1;
      await this.queue.ack(entry.id);
      return false;
    }

    try {
      const result = await this.store.upsertTraceEvent(event);
      // ACK strictly after commit succeeds so failures remain pending for reclaim.
      await this.queue.ack(entry.id);
      this.stats.processed += 1;
      if (result.inserted) {
        this.stats.inserted += 1;
      } else {
        this.stats.duplicates += 1;
      }
      return true;
    } catch {
      this.stats.failed += 1;
      return false;
    }
  }
}
