import type { ProviderId, RedactionCategory, RoutingPolicyId } from "./types.js";

export interface RouteDeploymentConfig {
  provider: ProviderId;
  model: string;
  enabled?: boolean;
  priority: number;
  credentialPool?: string;
  capabilities?: {
    tools?: boolean;
    stream?: boolean;
  };
}

export interface RouteCandidateEvidenceInput extends RouteDeploymentConfig {
  promptMicroInrPer1k?: number | null;
  completionMicroInrPer1k?: number | null;
  priceRevisionId?: string | null;
  fxRevision?: string | null;
  recentHealthyTtftMs?: number | null;
  ttftSampleSize?: number;
  ttftLastUpdatedMs?: number | null;
  /** Consider TTFT stale after 15 minutes without fresh samples. */
  ttftStale?: boolean;
  approvedQualityScore?: number | null;
  qualitySource?: string | null;
  qualityUpdatedIso?: string | null;
  /** Legacy total per-1k shorthand retained for backward compatibility with existing tests. */
  configuredCostMicroInrPer1k?: number;
}

export interface RoutePreviewProfile {
  model: string;
  requiresStream: boolean;
  requiresTools: boolean;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
}

export interface RouteCandidateDecision {
  provider: ProviderId;
  model: string;
  priority: number;
  status: "winner" | "backup" | "excluded";
  reasonCode:
    | "policy_winner"
    | "explicit_model_override"
    | "configured_order_winner"
    | "policy_backup"
    | "configured_order_backup"
    | "provider_not_configured"
    | "deployment_disabled"
    | "missing_tool_support"
    | "missing_stream_support";
  reasonText: string;
  evidenceSource: string;
  evidenceMissing: boolean;
  evidenceStale: boolean;
  estimatedCostMicroInr: number | null;
  priceRevisionId: string | null;
  ttftMs: number | null;
  ttftSampleSize: number;
  ttftAgeSeconds: number | null;
  qualityScore: number | null;
  qualitySource: string | null;
}

export interface RoutePlanExcluded {
  provider: ProviderId;
  model: string;
  reason: string;
}

export interface RoutePlanEvidenceResult {
  policy: RoutingPolicyId;
  selected: RouteCandidateEvidenceInput[];
  excluded: RoutePlanExcluded[];
  decisions: RouteCandidateDecision[];
  reason: string;
  usedConfiguredOrder: boolean;
  coldStart: boolean;
  explicitModelOverridesPolicy: boolean;
  observedAtIso: string;
}

const DEFAULT_TTFT_STALE_MS = 15 * 60 * 1000;

function estimateMicroInrFromRates(
  candidate: RouteCandidateEvidenceInput,
  promptTokens: number,
  completionTokens: number,
): number | null {
  if (
    typeof candidate.promptMicroInrPer1k === "number" &&
    typeof candidate.completionMicroInrPer1k === "number"
  ) {
    const num =
      BigInt(Math.max(0, Math.round(promptTokens))) *
        BigInt(Math.max(0, Math.round(candidate.promptMicroInrPer1k))) +
      BigInt(Math.max(0, Math.round(completionTokens))) *
        BigInt(Math.max(0, Math.round(candidate.completionMicroInrPer1k)));
    return num === 0n ? 0 : Number((num + 999n) / 1000n);
  }
  if (typeof candidate.configuredCostMicroInrPer1k === "number") {
    const totalTok = BigInt(Math.max(0, Math.round(promptTokens + completionTokens)));
    const rate = BigInt(Math.max(0, Math.round(candidate.configuredCostMicroInrPer1k)));
    const num = totalTok * rate;
    return num === 0n ? 0 : Number((num + 999n) / 1000n);
  }
  return null;
}

function buildEvidenceDescription(params: {
  candidate: RouteCandidateEvidenceInput;
  policy: RoutingPolicyId;
  promptTokens: number;
  completionTokens: number;
  nowMs: number;
}): {
  text: string;
  missing: boolean;
  stale: boolean;
  estimatedCostMicroInr: number | null;
  ttftAgeSeconds: number | null;
} {
  const { candidate, policy, promptTokens, completionTokens, nowMs } = params;
  const estCost = estimateMicroInrFromRates(candidate, promptTokens, completionTokens);
  const sampleSize = candidate.ttftSampleSize ?? (typeof candidate.recentHealthyTtftMs === "number" ? 1 : 0);
  const ttftAgeSeconds =
    typeof candidate.ttftLastUpdatedMs === "number" && Number.isFinite(candidate.ttftLastUpdatedMs)
      ? Math.max(0, Math.round((nowMs - candidate.ttftLastUpdatedMs) / 1000))
      : null;
  const ttftStale =
    Boolean(candidate.ttftStale) ||
    (typeof candidate.ttftLastUpdatedMs === "number" && nowMs - candidate.ttftLastUpdatedMs > DEFAULT_TTFT_STALE_MS);

  if (policy === "cheapest") {
    if (estCost === null) {
      return {
        text: "Missing rate revision — using configured order",
        missing: true,
        stale: false,
        estimatedCostMicroInr: null,
        ttftAgeSeconds,
      };
    }
    const rev = candidate.priceRevisionId ? `Rate rev ${candidate.priceRevisionId}` : "Configured rate";
    const fx = candidate.fxRevision ? ` (${candidate.fxRevision})` : "";
    return {
      text: `${rev}${fx} · est. ${(estCost / 1_000_000).toFixed(6).replace(/0+$/, "").replace(/\.$/, "")} INR for ${promptTokens} in / ${completionTokens} out`,
      missing: false,
      stale: false,
      estimatedCostMicroInr: estCost,
      ttftAgeSeconds,
    };
  }

  if (policy === "fastest") {
    if (typeof candidate.recentHealthyTtftMs !== "number") {
      return {
        text: "No healthy TTFT samples yet — using configured order",
        missing: true,
        stale: false,
        estimatedCostMicroInr: estCost,
        ttftAgeSeconds: null,
      };
    }
    const ageLabel =
      ttftAgeSeconds === null
        ? "age unknown"
        : ttftAgeSeconds < 60
          ? `${ttftAgeSeconds}s ago`
          : `${Math.round(ttftAgeSeconds / 60)}m ago`;
    return {
      text: `Healthy TTFT p50 ${Math.round(candidate.recentHealthyTtftMs)} ms (n=${sampleSize}, ${ageLabel})${ttftStale ? " · stale" : ""}`,
      missing: false,
      stale: ttftStale,
      estimatedCostMicroInr: estCost,
      ttftAgeSeconds,
    };
  }

  if (policy === "best_quality") {
    if (typeof candidate.approvedQualityScore !== "number") {
      return {
        text: "No approved quality score — using configured order",
        missing: true,
        stale: false,
        estimatedCostMicroInr: estCost,
        ttftAgeSeconds,
      };
    }
    const src = candidate.qualitySource ?? "approved catalog";
    return {
      text: `Approved score ${candidate.approvedQualityScore.toFixed(2)} (${src})`,
      missing: false,
      stale: false,
      estimatedCostMicroInr: estCost,
      ttftAgeSeconds,
    };
  }

  return {
    text: `Configured priority #${candidate.priority + 1}`,
    missing: false,
    stale: false,
    estimatedCostMicroInr: estCost,
    ttftAgeSeconds,
  };
}

/**
 * Single pure deterministic route planner shared identically by:
 * - Gateway live inference (`POST /v1/chat/completions`)
 * - Routing Studio read-only preview (`POST /api/routes/:team/:route/preview`)
 *
 * Guarantees preview and execution parity. Never invents prices, TTFT, or quality scores.
 */
export function planRouteWithEvidence(input: {
  requestedModel: string;
  policy: RoutingPolicyId;
  candidates: readonly RouteCandidateEvidenceInput[];
  configuredProviders: ReadonlySet<ProviderId>;
  requiresTools: boolean;
  requiresStream: boolean;
  estimatedPromptTokens?: number;
  estimatedCompletionTokens?: number;
  nowMs?: number;
}): RoutePlanEvidenceResult {
  const nowMs = input.nowMs ?? Date.now();
  const promptTokens = input.estimatedPromptTokens ?? 250;
  const completionTokens = input.estimatedCompletionTokens ?? 150;
  const eligible: RouteCandidateEvidenceInput[] = [];
  const excluded: RoutePlanExcluded[] = [];
  const excludedDecisions: RouteCandidateDecision[] = [];

  for (const candidate of input.candidates) {
    const evDesc = buildEvidenceDescription({
      candidate,
      policy: input.policy,
      promptTokens,
      completionTokens,
      nowMs,
    });
    const baseDecision = {
      provider: candidate.provider,
      model: candidate.model,
      priority: candidate.priority,
      status: "excluded" as const,
      evidenceSource: evDesc.text,
      evidenceMissing: evDesc.missing,
      evidenceStale: evDesc.stale,
      estimatedCostMicroInr: evDesc.estimatedCostMicroInr,
      priceRevisionId: candidate.priceRevisionId ?? null,
      ttftMs: candidate.recentHealthyTtftMs ?? null,
      ttftSampleSize:
        candidate.ttftSampleSize ??
        (typeof candidate.recentHealthyTtftMs === "number" ? 1 : 0),
      ttftAgeSeconds: evDesc.ttftAgeSeconds,
      qualityScore: candidate.approvedQualityScore ?? null,
      qualitySource: candidate.qualitySource ?? null,
    };

    if (candidate.enabled === false) {
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "deployment_disabled",
      });
      excludedDecisions.push({
        ...baseDecision,
        reasonCode: "deployment_disabled",
        reasonText: "Disabled on this route revision.",
      });
      continue;
    }
    if (!input.configuredProviders.has(candidate.provider)) {
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "provider_not_configured",
      });
      excludedDecisions.push({
        ...baseDecision,
        reasonCode: "provider_not_configured",
        reasonText: `Provider "${candidate.provider}" is not configured on this gateway.`,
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
      excludedDecisions.push({
        ...baseDecision,
        reasonCode: "missing_tool_support",
        reasonText: "Excluded because this request requires tool calling.",
      });
      continue;
    }
    if (input.requiresStream && !supportsStream) {
      excluded.push({
        provider: candidate.provider,
        model: candidate.model,
        reason: "missing_stream_support",
      });
      excludedDecisions.push({
        ...baseDecision,
        reasonCode: "missing_stream_support",
        reasonText: "Excluded because this request requires streaming.",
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
      decisions: excludedDecisions,
      reason: "No compatible configured deployment matched request capabilities.",
      usedConfiguredOrder: false,
      coldStart: false,
      explicitModelOverridesPolicy: false,
      observedAtIso: new Date(nowMs).toISOString(),
    };
  }

  const getCostMetric = (c: RouteCandidateEvidenceInput): number | null => {
    const est = estimateMicroInrFromRates(c, promptTokens, completionTokens);
    return est;
  };

  const allHavePolicyEvidence =
    input.policy === "cheapest"
      ? eligible.every((c) => getCostMetric(c) !== null)
      : input.policy === "fastest"
        ? eligible.every((c) => typeof c.recentHealthyTtftMs === "number")
        : input.policy === "best_quality"
          ? eligible.every((c) => typeof c.approvedQualityScore === "number")
          : false;

  const coldStart = input.policy !== "default" && !allHavePolicyEvidence;
  const usedConfiguredOrder = input.policy === "default" || coldStart;

  const ranked = [...eligible].sort((a, b) => {
    if (usedConfiguredOrder) {
      return (
        a.priority - b.priority ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model)
      );
    }
    if (input.policy === "cheapest") {
      const diff = (getCostMetric(a) ?? 0) - (getCostMetric(b) ?? 0);
      if (diff !== 0) return diff;
    } else if (input.policy === "fastest") {
      const diff = (a.recentHealthyTtftMs ?? 0) - (b.recentHealthyTtftMs ?? 0);
      if (diff !== 0) return diff;
    } else if (input.policy === "best_quality") {
      const diff = (b.approvedQualityScore ?? 0) - (a.approvedQualityScore ?? 0);
      if (diff !== 0) return diff;
    }
    return (
      a.priority - b.priority ||
      a.provider.localeCompare(b.provider) ||
      a.model.localeCompare(b.model)
    );
  });

  const requested = input.requestedModel.trim().toLowerCase();
  let explicitModelOverridesPolicy = false;
  let reason: string;

  if (requested !== "auto") {
    const explicitIdx = ranked.findIndex((c) => c.model.toLowerCase() === requested);
    if (explicitIdx >= 0) {
      const explicit = ranked[explicitIdx];
      if (explicit) {
        ranked.splice(explicitIdx, 1);
        ranked.unshift(explicit);
        explicitModelOverridesPolicy = true;
        reason = `Explicit compatible model ${explicit.provider}:${explicit.model} prioritized with ${ranked.length - 1} policy backup(s).`;
      } else {
        reason = `Auto routed by configured order (${ranked[0]?.provider}:${ranked[0]?.model}).`;
      }
    } else {
      reason = usedConfiguredOrder
        ? input.policy === "default"
          ? `Unknown model routed using configured order (${ranked[0]?.provider}:${ranked[0]?.model}).`
          : `Using configured order (${ranked[0]?.provider}:${ranked[0]?.model}); insufficient ${input.policy} evidence.`
        : `Unknown model routed by ${input.policy} policy (${ranked[0]?.provider}:${ranked[0]?.model}).`;
    }
  } else {
    reason = usedConfiguredOrder
      ? input.policy === "default"
        ? `Using configured order (${ranked[0]?.provider}:${ranked[0]?.model}).`
        : `Using configured order (${ranked[0]?.provider}:${ranked[0]?.model}); insufficient ${input.policy} evidence.`
      : `Auto routed by ${input.policy} policy (${ranked[0]?.provider}:${ranked[0]?.model}).`;
  }

  const selectedDecisions: RouteCandidateDecision[] = ranked.map((c, idx) => {
    const evDesc = buildEvidenceDescription({
      candidate: c,
      policy: input.policy,
      promptTokens,
      completionTokens,
      nowMs,
    });
    const isWinner = idx === 0;
    const reasonCode = isWinner
      ? explicitModelOverridesPolicy
        ? "explicit_model_override"
        : usedConfiguredOrder
          ? "configured_order_winner"
          : "policy_winner"
      : usedConfiguredOrder
        ? "configured_order_backup"
        : "policy_backup";
    const reasonText = isWinner
      ? explicitModelOverridesPolicy
        ? `Explicitly requested model "${input.requestedModel}" overrides ${input.policy} ordering.`
        : usedConfiguredOrder
          ? input.policy === "default"
            ? "Using configured order."
            : `Using configured order — incomplete ${input.policy} evidence.`
          : `Selected first under ${input.policy} policy.`
      : `Backup #${idx} if higher-ranked deployments fail before stream commitment.`;

    return {
      provider: c.provider,
      model: c.model,
      priority: c.priority,
      status: isWinner ? "winner" : "backup",
      reasonCode,
      reasonText,
      evidenceSource: evDesc.text,
      evidenceMissing: evDesc.missing,
      evidenceStale: evDesc.stale,
      estimatedCostMicroInr: evDesc.estimatedCostMicroInr,
      priceRevisionId: c.priceRevisionId ?? null,
      ttftMs: c.recentHealthyTtftMs ?? null,
      ttftSampleSize:
        c.ttftSampleSize ??
        (typeof c.recentHealthyTtftMs === "number" ? 1 : 0),
      ttftAgeSeconds: evDesc.ttftAgeSeconds,
      qualityScore: c.approvedQualityScore ?? null,
      qualitySource: c.qualitySource ?? null,
    };
  });

  return {
    policy: input.policy,
    selected: ranked,
    excluded,
    decisions: [...selectedDecisions, ...excludedDecisions],
    reason,
    usedConfiguredOrder,
    coldStart,
    explicitModelOverridesPolicy,
    observedAtIso: new Date(nowMs).toISOString(),
  };
}

export interface RouteSummaryItem {
  teamId: string;
  teamSlug: string;
  teamName: string;
  environment: string;
  routeKey: string;
  activeVersion: number;
  policy: RoutingPolicyId;
  defaultProvider: ProviderId;
  defaultModel: string;
  deploymentCount: number;
  canPublish: boolean;
}

export interface RouteRevisionRecord {
  id: string;
  teamId: string;
  teamSlug: string;
  routeKey: string;
  version: number;
  policy: RoutingPolicyId;
  defaultProvider: ProviderId;
  defaultModel: string;
  deployments: readonly RouteDeploymentConfig[];
  isActive: boolean;
  publishedByLogin: string | null;
  rolledBackFromVersion: number | null;
  changeSummary: string | null;
  createdAtIso: string;
}

export interface RouteStudioDetailResponse {
  team: {
    id: string;
    slug: string;
    name: string;
    environment: string;
    blockedTopics: readonly string[];
    blockedTopicsVersion: number;
  };
  routeKey: string;
  activeRevision: RouteRevisionRecord;
  revisions: readonly RouteRevisionRecord[];
  catalog: readonly RouteCandidateEvidenceInput[];
  configuredProviders: readonly ProviderId[];
  permissions: {
    canPreview: boolean;
    canPublish: boolean;
    canRunChaos: boolean;
    canEditBlockedTopics: boolean;
  };
  chaosEnabled: boolean;
  isSimulated: boolean;
}

export interface RoutePreviewResponse {
  observedAtIso: string;
  profile: RoutePreviewProfile;
  activeVersion: number;
  activePlan: RoutePlanEvidenceResult;
  draftPlan: RoutePlanEvidenceResult;
  hasDiff: boolean;
}

export type ChaosScenarioId =
  | "primary_unavailable"
  | "upstream_429"
  | "timeout_before_first_event"
  | "stream_interrupted_after_content"
  | "all_unavailable";

export interface ChaosEventItem {
  ordinal: number;
  kind: "attempt" | "fallback" | "retry" | "interrupted" | "error" | "completed";
  provider: ProviderId | null;
  model: string | null;
  synthetic: boolean;
  statusCode: number | null;
  durationMs: number;
  timeToFirstTokenMs: number | null;
  detail: string;
}

export interface ChaosRunSideResult {
  runLabel: "Baseline" | "Fault injected";
  outcome: "delivered" | "recovered" | "interrupted" | "failed";
  statusCode: number | null;
  providerSequence: readonly string[];
  firstEventMs: number | null;
  totalDurationMs: number;
  attemptCount: number;
  toolCallObserved: boolean;
  simulatedCostMicroInr: number | null;
  errorCode: string | null;
  traceId: string | null;
  events: readonly ChaosEventItem[];
}

export interface ChaosExperimentResponse {
  sessionId: string;
  scenario: ChaosScenarioId;
  scenarioLabel: string;
  headline: string;
  comparisonNote: string;
  isolated: true;
  baseline: ChaosRunSideResult;
  faultInjected: ChaosRunSideResult;
  ranAtIso: string;
  remainingRunsInSession: number;
}

export interface PrivacyCategoryCount {
  category: RedactionCategory;
  label: string;
  maskedFieldCount: number;
}

export interface PrivacyLensResponse {
  teamSlug: string;
  teamName: string;
  routeKey: string;
  fromIso: string;
  toIso: string;
  intervalLabelIst: string;
  totalRequests: number;
  legacyUnknownMetadataCount: number;
  hasCoverageGap: boolean;
  coverageNote: string | null;
  droppedEventCount: number;
  maskedFieldCounts: readonly PrivacyCategoryCount[];
  totalMaskedFields: number;
  maskedFieldsDisclaimer: string;
  blockedRequests: number;
  schemaRequestedCount: number;
  schemaValidFirstPass: number;
  schemaRepairedCount: number;
  schemaFailedCount: number;
  schemaInterruptedOrRefusedCount: number;
  literalTopicLimitation: string;
  blockedTopicsScopeNote: string;
  blockedTopics: readonly string[];
  blockedTopicsVersion: number;
  canEditBlockedTopics: boolean;
  isSimulated: boolean;
}

export interface RedactionDemoSample {
  id: string;
  label: string;
  description: string;
}

export interface RedactionDemoResponse {
  sampleId: string;
  label: string;
  beforeText: string;
  afterText: string;
  counts: Partial<Record<RedactionCategory, number>>;
  totalRedacted: number;
  note: string;
}
