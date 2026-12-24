/**
 * Lightweight rolling healthy TTFT tracker per provider:model deployment.
 * Returns undefined on cold start so route planner falls back to configured priority.
 */
export interface TtftStats {
  medianMs: number;
  sampleSize: number;
  lastUpdatedMs: number;
}

export class RollingTtftTracker {
  private readonly maxSamples: number;
  private readonly samples = new Map<string, { values: number[]; lastUpdatedMs: number }>();

  constructor(maxSamples = 20) {
    this.maxSamples = Math.max(1, maxSamples);
  }

  record(provider: string, model: string, ttftMs: number, nowMs = Date.now()): void {
    if (!Number.isFinite(ttftMs) || ttftMs < 0) return;
    const key = `${provider}:${model}`;
    const entry = this.samples.get(key) ?? { values: [], lastUpdatedMs: nowMs };
    entry.values.push(Math.round(ttftMs));
    if (entry.values.length > this.maxSamples) {
      entry.values.shift();
    }
    entry.lastUpdatedMs = nowMs;
    this.samples.set(key, entry);
  }

  getStats(provider: string, model: string): TtftStats | undefined {
    const entry = this.samples.get(`${provider}:${model}`);
    if (!entry || entry.values.length === 0) return undefined;
    const sorted = [...entry.values].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (median === undefined) return undefined;
    return {
      medianMs: median,
      sampleSize: entry.values.length,
      lastUpdatedMs: entry.lastUpdatedMs,
    };
  }

  getMedianMs(provider: string, model: string): number | undefined {
    return this.getStats(provider, model)?.medianMs;
  }
}
