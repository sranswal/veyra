/**
 * Lightweight rolling healthy TTFT tracker per provider:model deployment.
 * Returns undefined on cold start so route planner falls back to configured priority.
 */
export class RollingTtftTracker {
  private readonly maxSamples: number;
  private readonly samples = new Map<string, number[]>();

  constructor(maxSamples = 20) {
    this.maxSamples = Math.max(1, maxSamples);
  }

  record(provider: string, model: string, ttftMs: number): void {
    if (!Number.isFinite(ttftMs) || ttftMs < 0) return;
    const key = `${provider}:${model}`;
    const list = this.samples.get(key) ?? [];
    list.push(Math.round(ttftMs));
    if (list.length > this.maxSamples) {
      list.shift();
    }
    this.samples.set(key, list);
  }

  getMedianMs(provider: string, model: string): number | undefined {
    const list = this.samples.get(`${provider}:${model}`);
    if (!list || list.length === 0) return undefined;
    const sorted = [...list].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }
}
