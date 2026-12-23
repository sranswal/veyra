import type { ProviderId } from "@veyra/contracts";

export type RoutingPolicy =
  | "default"
  | "cheapest"
  | "fastest"
  | "best_quality";

export interface RouteCandidate {
  provider: ProviderId;
  model: string;
  credentialPool?: string;
  priority: number;
  capabilities?: {
    tools?: boolean;
    stream?: boolean;
  };
  /** Configured rate in micro-INR per 1k tokens; omit when unknown (never synthesize). */
  configuredCostMicroInrPer1k?: number;
  /** Measured recent healthy time-to-first-token in ms; omit on cold start. */
  recentHealthyTtftMs?: number;
  /** Approved eval quality score (0..1); omit when unapproved. */
  approvedQualityScore?: number;
}

export interface RoutePlanInput {
  requestedModel: string;
  policy: RoutingPolicy;
  candidates: readonly RouteCandidate[];
  configuredProviders: ReadonlySet<ProviderId>;
  requiresTools: boolean;
  requiresStream: boolean;
}

export interface ExcludedCandidate {
  provider: ProviderId;
  model: string;
  reason: string;
}

export interface RoutePlanResult {
  policy: RoutingPolicy;
  selected: RouteCandidate[];
  excluded: ExcludedCandidate[];
  reason: string;
}

function compareByPolicy(
  a: RouteCandidate,
  b: RouteCandidate,
  policy: RoutingPolicy,
): { diff: number; metricUsed: boolean } {
  if (policy === "cheapest") {
    if (
      typeof a.configuredCostMicroInrPer1k === "number" &&
      typeof b.configuredCostMicroInrPer1k === "number"
    ) {
      if (a.configuredCostMicroInrPer1k !== b.configuredCostMicroInrPer1k) {
        return {
          diff: a.configuredCostMicroInrPer1k - b.configuredCostMicroInrPer1k,
          metricUsed: true,
        };
      }
      return { diff: a.priority - b.priority, metricUsed: true };
    }
    return { diff: a.priority - b.priority, metricUsed: false };
  }

  if (policy === "fastest") {
    if (
      typeof a.recentHealthyTtftMs === "number" &&
      typeof b.recentHealthyTtftMs === "number"
    ) {
      if (a.recentHealthyTtftMs !== b.recentHealthyTtftMs) {
        return {
          diff: a.recentHealthyTtftMs - b.recentHealthyTtftMs,
          metricUsed: true,
        };
      }
      return { diff: a.priority - b.priority, metricUsed: true };
    }
    return { diff: a.priority - b.priority, metricUsed: false };
  }

  if (policy === "best_quality") {
    if (
      typeof a.approvedQualityScore === "number" &&
      typeof b.approvedQualityScore === "number"
    ) {
      if (a.approvedQualityScore !== b.approvedQualityScore) {
        return {
          diff: b.approvedQualityScore - a.approvedQualityScore,
          metricUsed: true,
        };
      }
      return { diff: a.priority - b.priority, metricUsed: true };
    }
    return { diff: a.priority - b.priority, metricUsed: false };
  }

  return { diff: a.priority - b.priority, metricUsed: false };
}

/**
 * Pure, deterministic route planner.
 * 1. Filters out unconfigured providers and incompatible capabilities.
 * 2. Ranks eligible deployments by policy when ALL candidates have real evidence,
 *    falling back cleanly to deterministic configured priority on ties or cold start.
 * 3. Places an explicitly requested compatible model first while retaining policy-ordered backups.
 */
export function planRoute(input: RoutePlanInput): RoutePlanResult {
  const eligible: RouteCandidate[] = [];
  const excluded: ExcludedCandidate[] = [];

  for (const candidate of input.candidates) {
    if (!input.configuredProviders.has(candidate.provider)) {
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "provider_not_configured",
      });
      continue;
    }
    const supportsTools = candidate.capabilities?.tools ?? true;
    const supportsStream = candidate.capabilities?.stream ?? true;
    if (input.requiresTools && !supportsTools) {
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "missing_tool_support",
      });
      continue;
    }
    if (input.requiresStream && !supportsStream) {
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "missing_stream_support",
      });
      continue;
    }
    eligible.push(candidate);
  }

  if (eligible.length === 0) {
    return {
      policy: input.policy,
      selected: [],
      excluded,
      reason: "No compatible configured deployment matched request capabilities.",
    };
  }

  const allHavePolicyEvidence =
    input.policy === "cheapest"
      ? eligible.every((c) => typeof c.configuredCostMicroInrPer1k === "number")
      : input.policy === "fastest"
        ? eligible.every((c) => typeof c.recentHealthyTtftMs === "number")
        : input.policy === "best_quality"
          ? eligible.every((c) => typeof c.approvedQualityScore === "number")
          : false;

  const ranked = [...eligible].sort((a, b) => {
    if (!allHavePolicyEvidence || input.policy === "default") {
      return (
        a.priority - b.priority ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model)
      );
    }
    const cmp = compareByPolicy(a, b, input.policy);
    if (cmp.diff !== 0) return cmp.diff;
    return (
      a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)
    );
  });

  const requested = input.requestedModel.trim().toLowerCase();
  let reason: string;

  if (requested !== "auto") {
    const explicitIdx = ranked.findIndex(
      (c) => c.model.toLowerCase() === requested,
    );
    if (explicitIdx >= 0) {
      const explicit = ranked[explicitIdx];
      if (explicit) {
        ranked.splice(explicitIdx, 1);
        ranked.unshift(explicit);
        reason = `Explicit compatible model ${explicit.provider}:${explicit.model} prioritized with ${ranked.length - 1} policy backup(s).`;
        return {
          policy: input.policy,
          selected: ranked,
          excluded,
          reason,
        };
      }
    }
    reason = allHavePolicyEvidence
      ? `Unknown model routed by ${input.policy} policy (${ranked[0]?.provider}:${ranked[0]?.model}).`
      : `Unknown model routed by configured order (${ranked[0]?.provider}:${ranked[0]?.model}); insufficient ${input.policy} evidence.`;
    return { policy: input.policy, selected: ranked, excluded, reason };
  }

  reason = allHavePolicyEvidence
    ? `Auto routed by ${input.policy} policy (${ranked[0]?.provider}:${ranked[0]?.model}).`
    : input.policy === "default"
      ? `Auto routed by configured order (${ranked[0]?.provider}:${ranked[0]?.model}).`
      : `Auto routed by configured order (${ranked[0]?.provider}:${ranked[0]?.model}); insufficient ${input.policy} evidence.`;

  return {
    policy: input.policy,
    selected: ranked,
    excluded,
    reason,
  };
}
