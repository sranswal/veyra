import {
  planRouteWithEvidence,
  type ProviderId,
  type RouteCandidateDecision,
  type RouteCandidateEvidenceInput,
  type RoutePlanEvidenceResult,
  type RoutingPolicyId,
} from "@veyra/contracts";

export type RoutingPolicy = RoutingPolicyId;

export type RouteCandidate = RouteCandidateEvidenceInput;

export interface RoutePlanInput {
  requestedModel: string;
  policy: RoutingPolicy;
  candidates: readonly RouteCandidate[];
  configuredProviders: ReadonlySet<ProviderId>;
  requiresTools: boolean;
  requiresStream: boolean;
  estimatedPromptTokens?: number;
  estimatedCompletionTokens?: number;
  nowMs?: number;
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
  decisions: RouteCandidateDecision[];
  reason: string;
  usedConfiguredOrder: boolean;
  coldStart: boolean;
  explicitModelOverridesPolicy: boolean;
  observedAtIso: string;
}

/**
 * Delegates directly to the SINGLE shared deterministic route planner in @veyra/contracts
 * so Routing Studio previews and live gateway inference always execute identical logic.
 */
export function planRoute(input: RoutePlanInput): RoutePlanResult {
  const res: RoutePlanEvidenceResult = planRouteWithEvidence(input);
  return {
    policy: res.policy,
    selected: res.selected,
    excluded: res.excluded,
    decisions: res.decisions,
    reason: res.reason,
    usedConfiguredOrder: res.usedConfiguredOrder,
    coldStart: res.coldStart,
    explicitModelOverridesPolicy: res.explicitModelOverridesPolicy,
    observedAtIso: res.observedAtIso,
  };
}
