import type { ActivityFilter, ActivityMetrics, TraceRecord } from "./types.js";

/**
 * Nearest-rank percentile matching docs/product.md:
 * rank = ceil((percentile / 100) * n), 1-indexed.
 */
export function computeNearestRankPercentile(
  values: readonly number[],
  percentile: number,
): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(100, percentile));
  const index = Math.max(0, Math.ceil((clamped / 100) * sorted.length) - 1);
  return sorted[index] ?? null;
}

export function computeActivityMetrics(
  requests: readonly TraceRecord[],
): ActivityMetrics {
  if (requests.length === 0) {
    return {
      count: 0,
      p50Ms: null,
      p95Ms: null,
      finalGatewayErrors: 0,
      totalMicroInr: 0,
      pendingUsageCount: 0,
      pricedCount: 0,
      eligibleCacheLookups: 0,
      cacheHits: 0,
      fallbackSuccessCount: 0,
    };
  }

  const durations = requests.map((r) => r.totalDurationMs);
  let finalGatewayErrors = 0;
  let totalMicroInr = 0;
  let pendingUsageCount = 0;
  let pricedCount = 0;
  let eligibleCacheLookups = 0;
  let cacheHits = 0;
  let fallbackSuccessCount = 0;

  for (const req of requests) {
    if (req.gatewayStatus === "error" || req.gatewayStatus === "interrupted") {
      finalGatewayErrors += 1;
    } else if (req.usedFallback) {
      fallbackSuccessCount += 1;
    }

    if (req.costMicroInr === null || req.usagePending) {
      pendingUsageCount += 1;
    } else {
      totalMicroInr += req.costMicroInr;
      pricedCount += 1;
    }

    if (req.cacheEligible) {
      eligibleCacheLookups += 1;
      if (req.cacheDecision === "hit") {
        cacheHits += 1;
      }
    }
  }

  return {
    count: requests.length,
    p50Ms: computeNearestRankPercentile(durations, 50),
    p95Ms: computeNearestRankPercentile(durations, 95),
    finalGatewayErrors,
    totalMicroInr,
    pendingUsageCount,
    pricedCount,
    eligibleCacheLookups,
    cacheHits,
    fallbackSuccessCount,
  };
}

export function filterActivityRequests(
  requests: readonly TraceRecord[],
  filter: ActivityFilter,
): TraceRecord[] {
  return requests.filter((req) => {
    if (filter.provider !== "all" && req.finalProvider !== filter.provider) {
      return false;
    }
    if (filter.fallbackOnly && !req.usedFallback) {
      return false;
    }
    switch (filter.status) {
      case "all":
        return true;
      case "failed_verification":
        return req.outcomeVerdict === "failed_verification";
      case "verified":
        return req.outcomeVerdict === "verified";
      case "unverified":
        return req.outcomeVerdict === "unverified";
      case "fallback":
        return req.usedFallback;
      case "gateway_error":
        return (
          req.gatewayStatus === "error" || req.gatewayStatus === "interrupted"
        );
    }
  });
}
