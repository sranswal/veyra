import type { AnyTraceEvent } from "@veyra/contracts";
import type { Redis } from "ioredis";

export interface TraceStreamPublisher {
  publish(event: AnyTraceEvent): Promise<void>;
}

export interface TraceBufferStats {
  capacity: number;
  pendingCount: number;
  publishedCount: number;
  droppedCount: number;
  lastError: string | null;
}

export class NonBlockingTraceBuffer {
  private readonly capacity: number;
  private readonly publisher: TraceStreamPublisher;
  private readonly queue: AnyTraceEvent[] = [];
  private draining = false;
  private publishedCount = 0;
  private droppedCount = 0;
  private lastError: string | null = null;
  private idleWaiters: Array<() => void> = [];

  constructor(options: {
    capacity: number;
    publisher: TraceStreamPublisher;
  }) {
    this.capacity = Math.max(1, options.capacity);
    this.publisher = options.publisher;
  }

  /**
   * Nonblocking bounded offer. NEVER awaits Redis or network I/O on the request path.
   */
  tryOffer(event: AnyTraceEvent): boolean {
    if (this.queue.length >= this.capacity) {
      this.droppedCount += 1;
      return false;
    }
    this.queue.push(event);
    this.scheduleDrain();
    return true;
  }

  getStats(): TraceBufferStats {
    return {
      capacity: this.capacity,
      pendingCount: this.queue.length,
      publishedCount: this.publishedCount,
      droppedCount: this.droppedCount,
      lastError: this.lastError,
    };
  }

  async flush(): Promise<void> {
    if (this.queue.length === 0 && !this.draining) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
      this.scheduleDrain();
    });
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => {
      void this.drainLoop();
    });
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) continue;
      try {
        await this.publisher.publish(next);
        this.publishedCount += 1;
        this.lastError = null;
      } catch (err) {
        this.droppedCount += 1;
        this.lastError =
          err instanceof Error ? err.message : "trace_publish_failed";
      }
    }
    this.draining = false;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}

export function createRedisStreamPublisher(
  redis: Redis,
  streamKey: string,
): TraceStreamPublisher {
  return {
    async publish(event: AnyTraceEvent) {
      await redis.xadd(
        streamKey,
        "MAXLEN",
        "~",
        "50000",
        "*",
        "event",
        JSON.stringify(event),
      );
    },
  };
}
