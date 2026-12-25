import type {
  ActivityWindow,
  AttemptKind,
  CacheDecision,
  CostStatus,
  FinalValidationStatus,
  GatewayStatus,
  OutcomeVerdict,
  PolicyDecision,
  ProviderAttempt,
  ProviderId,
  RedactionCategory,
  RedactionSummaryItem,
  SchemaValidationStatus,
  ToolEvidence,
  TraceEventAttempt,
  TraceEventV1,
  TraceEventV2,
  TraceRecord,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

const PROVIDER_IDS = new Set<ProviderId>(["openai", "groq", "gemini"]);
const COST_STATUSES = new Set<CostStatus>([
  "settled",
  "pending",
  "unpriced",
  "confirmed_zero",
]);
const ATTEMPT_KINDS = new Set<AttemptKind>([
  "primary",
  "retry",
  "fallback",
  "repair",
]);
const POLICY_DECISIONS = new Set<PolicyDecision>(["allowed", "blocked_topic"]);
const SCHEMA_VALIDATION_STATUSES = new Set<SchemaValidationStatus>([
  "not_requested",
  "valid",
  "invalid_repaired",
  "invalid_failed",
  "refused",
  "interrupted",
  "skipped_error",
]);
const FINAL_VALIDATION_STATUSES = new Set<FinalValidationStatus>([
  "not_requested",
  "valid",
  "invalid",
  "refused",
  "interrupted",
  "skipped",
]);
const GATEWAY_STATUSES = new Set<GatewayStatus>([
  "delivered",
  "error",
  "interrupted",
]);
const OUTCOME_VERDICTS = new Set<OutcomeVerdict>([
  "verified",
  "failed_verification",
  "unverified",
]);
const CACHE_DECISIONS = new Set<CacheDecision>([
  "hit",
  "miss",
  "bypassed_tool_call",
  "bypassed_pii",
  "bypassed_disabled",
  "bypassed_ineligible",
  "cache_unavailable",
]);
const REDACTION_CATEGORIES = new Set<RedactionCategory>([
  "phone",
  "email",
  "aadhaar",
  "pan",
]);
const ATTEMPT_OUTCOMES = new Set<ProviderAttempt["outcome"]>([
  "ok",
  "transient_error",
  "timeout",
  "interrupted",
  "client_error",
]);
const ENVIRONMENTS = new Set<TraceRecord["environment"]>([
  "Local",
  "Sandbox",
  "Staging",
  "Production",
]);

function isProviderId(value: unknown): value is ProviderId {
  return isString(value) && PROVIDER_IDS.has(value as ProviderId);
}

function parseAttempt(value: unknown): ProviderAttempt | null {
  if (!isRecord(value)) return null;
  if (
    !isString(value.id) ||
    !isProviderId(value.provider) ||
    !isString(value.model) ||
    !isFiniteNumber(value.statusCode) ||
    !isFiniteNumber(value.durationMs) ||
    !isBoolean(value.isFallback) ||
    !isString(value.outcome) ||
    !ATTEMPT_OUTCOMES.has(value.outcome as ProviderAttempt["outcome"])
  ) {
    return null;
  }

  const out: ProviderAttempt = {
    id: value.id,
    provider: value.provider,
    model: value.model,
    statusCode: value.statusCode,
    durationMs: value.durationMs,
    isFallback: value.isFallback,
    outcome: value.outcome as ProviderAttempt["outcome"],
  };
  if (isFiniteNumber(value.ordinal)) {
    out.ordinal = value.ordinal;
  }
  if (isString(value.attemptKind) && ATTEMPT_KINDS.has(value.attemptKind as AttemptKind)) {
    out.attemptKind = value.attemptKind as AttemptKind;
  }
  if (isBoolean(value.synthetic)) {
    out.synthetic = value.synthetic;
  }
  if (isFiniteNumber(value.timeToFirstTokenMs)) {
    out.timeToFirstTokenMs = value.timeToFirstTokenMs;
  }
  if (isString(value.note)) {
    out.note = value.note;
  }
  return out;
}

function parseRedactionItem(value: unknown): RedactionSummaryItem | null {
  if (!isRecord(value)) return null;
  if (
    !isString(value.category) ||
    !REDACTION_CATEGORIES.has(value.category as RedactionCategory) ||
    !isFiniteNumber(value.count) ||
    !isString(value.label)
  ) {
    return null;
  }
  return {
    category: value.category as RedactionCategory,
    count: value.count,
    label: value.label,
  };
}

function parseToolEvidence(value: unknown): ToolEvidence | null {
  if (!isRecord(value)) return null;
  if (
    !isString(value.toolName) ||
    !isString(value.rawResultValue) ||
    !isString(value.summary) ||
    !isString(value.detailText) ||
    !isString(value.ledgerStatus)
  ) {
    return null;
  }
  const out: ToolEvidence = {
    toolName: value.toolName,
    rawResultValue: value.rawResultValue,
    summary: value.summary,
    detailText: value.detailText,
    ledgerStatus: value.ledgerStatus,
  };
  if (isString(value.claimedQuote)) {
    out.claimedQuote = value.claimedQuote;
  }
  return out;
}

export function parseTraceRecord(value: unknown): TraceRecord | null {
  if (!isRecord(value)) return null;
  if (
    !isString(value.id) ||
    !isString(value.sessionId) ||
    !isString(value.team) ||
    !isString(value.environment) ||
    !ENVIRONMENTS.has(value.environment as TraceRecord["environment"]) ||
    !isString(value.route) ||
    !isString(value.title) ||
    !isString(value.shortLabel) ||
    !isNullableString(value.promptName) ||
    !isNullableString(value.promptVersion) ||
    !isString(value.timestampIst) ||
    !isString(value.timeOnlyIst) ||
    !isString(value.isoTimestamp) ||
    !isString(value.routingPolicy) ||
    !isString(value.gatewayStatus) ||
    !GATEWAY_STATUSES.has(value.gatewayStatus as GatewayStatus) ||
    !isString(value.gatewayStatusDetail) ||
    !isFiniteNumber(value.totalDurationMs) ||
    !Array.isArray(value.attempts) ||
    !isBoolean(value.usedFallback) ||
    !(value.finalProvider === null || isProviderId(value.finalProvider)) ||
    !isNullableString(value.model) ||
    !isBoolean(value.streamed) ||
    !isNullableString(value.finishReason) ||
    !isNullableString(value.errorCode) ||
    !isNullableNumber(value.promptTokens) ||
    !isNullableNumber(value.completionTokens) ||
    !isNullableNumber(value.totalTokens) ||
    !isNullableNumber(value.costMicroInr) ||
    !isBoolean(value.usagePending) ||
    !Array.isArray(value.redactedCategories) ||
    !isString(value.cacheDecision) ||
    !CACHE_DECISIONS.has(value.cacheDecision as CacheDecision) ||
    !isBoolean(value.cacheEligible) ||
    !isString(value.outcomeVerdict) ||
    !OUTCOME_VERDICTS.has(value.outcomeVerdict as OutcomeVerdict) ||
    !isString(value.outcomeLabel) ||
    !isString(value.outcomeHeadline) ||
    !isString(value.outcomeSummary) ||
    !isString(value.routingPrivacySummary) ||
    !isBoolean(value.isSyntheticFixture)
  ) {
    return null;
  }

  const attempts: ProviderAttempt[] = [];
  for (const rawAtt of value.attempts) {
    const parsed = parseAttempt(rawAtt);
    if (!parsed) return null;
    attempts.push(parsed);
  }

  const redactedCategories: RedactionSummaryItem[] = [];
  for (const rawItem of value.redactedCategories) {
    const parsed = parseRedactionItem(rawItem);
    if (!parsed) return null;
    redactedCategories.push(parsed);
  }

  const record: TraceRecord = {
    id: value.id,
    sessionId: value.sessionId,
    team: value.team,
    environment: value.environment as TraceRecord["environment"],
    route: value.route,
    title: value.title,
    shortLabel: value.shortLabel,
    promptName: value.promptName,
    promptVersion: value.promptVersion,
    timestampIst: value.timestampIst,
    timeOnlyIst: value.timeOnlyIst,
    isoTimestamp: value.isoTimestamp,
    routingPolicy: value.routingPolicy,
    gatewayStatus: value.gatewayStatus as GatewayStatus,
    gatewayStatusDetail: value.gatewayStatusDetail,
    totalDurationMs: value.totalDurationMs,
    attempts,
    usedFallback: value.usedFallback,
    finalProvider: value.finalProvider,
    model: value.model,
    streamed: value.streamed,
    finishReason: value.finishReason,
    errorCode: value.errorCode,
    promptTokens: value.promptTokens,
    completionTokens: value.completionTokens,
    totalTokens: value.totalTokens,
    costMicroInr: value.costMicroInr,
    usagePending: value.usagePending,
    redactedCategories,
    cacheDecision: value.cacheDecision as CacheDecision,
    cacheEligible: value.cacheEligible,
    outcomeVerdict: value.outcomeVerdict as OutcomeVerdict,
    outcomeLabel: value.outcomeLabel,
    outcomeHeadline: value.outcomeHeadline,
    outcomeSummary: value.outcomeSummary,
    routingPrivacySummary: value.routingPrivacySummary,
    isSyntheticFixture: value.isSyntheticFixture,
  };

  if (value.toolEvidence !== undefined) {
    const parsedEvidence = parseToolEvidence(value.toolEvidence);
    if (!parsedEvidence) return null;
    record.toolEvidence = parsedEvidence;
  }
  if (isString(value.routingReason)) {
    record.routingReason = value.routingReason;
  }
  if (isString(value.costStatus) && COST_STATUSES.has(value.costStatus as CostStatus)) {
    record.costStatus = value.costStatus as CostStatus;
  }
  if (isNullableString(value.limitResetAtIso)) {
    record.limitResetAtIso = value.limitResetAtIso;
  }
  if (
    isString(value.policyDecision) &&
    POLICY_DECISIONS.has(value.policyDecision as PolicyDecision)
  ) {
    record.policyDecision = value.policyDecision as PolicyDecision;
  }
  if (isNullableString(value.policyCode)) {
    record.policyCode = value.policyCode;
  }
  if (
    isString(value.schemaValidationStatus) &&
    SCHEMA_VALIDATION_STATUSES.has(
      value.schemaValidationStatus as SchemaValidationStatus,
    )
  ) {
    record.schemaValidationStatus =
      value.schemaValidationStatus as SchemaValidationStatus;
  }
  if (isBoolean(value.repairAttempted)) {
    record.repairAttempted = value.repairAttempted;
  }
  if (isNullableNumber(value.repairCostMicroInr)) {
    record.repairCostMicroInr = value.repairCostMicroInr;
  }
  if (isNullableNumber(value.repairDurationMs)) {
    record.repairDurationMs = value.repairDurationMs;
  }
  if (
    isString(value.finalValidationStatus) &&
    FINAL_VALIDATION_STATUSES.has(
      value.finalValidationStatus as FinalValidationStatus,
    )
  ) {
    record.finalValidationStatus =
      value.finalValidationStatus as FinalValidationStatus;
  }
  if (isString(value.teamId)) {
    record.teamId = value.teamId;
  }
  if (isNullableString(value.routeKey)) {
    record.routeKey = value.routeKey;
  }
  if (isNullableNumber(value.routeVersion)) {
    record.routeVersion = value.routeVersion;
  }
  if (isNullableString(value.promptDigest)) {
    record.promptDigest = value.promptDigest;
  }
  if (isNullableNumber(value.cacheSimilarity)) record.cacheSimilarity = value.cacheSimilarity;
  if (isNullableNumber(value.cacheThreshold)) record.cacheThreshold = value.cacheThreshold;
  if (isNullableNumber(value.cacheAgeMs)) record.cacheAgeMs = value.cacheAgeMs;
  if (isNullableString(value.cacheExpiresAtIso)) record.cacheExpiresAtIso = value.cacheExpiresAtIso;
  if (isNullableString(value.cacheReason)) record.cacheReason = value.cacheReason;
  if (isNullableString(value.cacheSourceRevision)) record.cacheSourceRevision = value.cacheSourceRevision;
  if (isString(value.localeNote)) {
    record.localeNote = value.localeNote;
  }

  return record;
}

export function parseActivityWindow(value: unknown): ActivityWindow | null {
  if (!isRecord(value)) return null;
  if (
    !isString(value.teamLabel) ||
    !isString(value.routeLabel) ||
    !isString(value.intervalLabel) ||
    !isString(value.environmentLabel) ||
    !isNullableString(value.promptVersionLabel) ||
    !Array.isArray(value.availableProviders) ||
    !isNullableString(value.coverageLabel) ||
    !isBoolean(value.isSampleData) ||
    !Array.isArray(value.requests) ||
    !isString(value.lastUpdatedIso)
  ) {
    return null;
  }

  const availableProviders: ProviderId[] = [];
  for (const p of value.availableProviders) {
    if (!isProviderId(p)) return null;
    availableProviders.push(p);
  }

  const requests: TraceRecord[] = [];
  for (const rawReq of value.requests) {
    const parsed = parseTraceRecord(rawReq);
    if (!parsed) return null;
    requests.push(parsed);
  }

  const out: ActivityWindow = {
    teamLabel: value.teamLabel,
    routeLabel: value.routeLabel,
    intervalLabel: value.intervalLabel,
    environmentLabel: value.environmentLabel,
    promptVersionLabel: value.promptVersionLabel,
    availableProviders,
    coverageLabel: value.coverageLabel,
    isSampleData: value.isSampleData,
    requests,
    lastUpdatedIso: value.lastUpdatedIso,
  };
  if (isBoolean(value.isTruncated)) {
    out.isTruncated = value.isTruncated;
  }
  if (isNullableString(value.nextCursor)) {
    out.nextCursor = value.nextCursor;
  }
  if (isFiniteNumber(value.totalCount)) {
    out.totalCount = value.totalCount;
  }
  return out;
}

export function parseTraceEventV1(value: unknown): TraceEventV1 | null {
  if (!isRecord(value)) return null;
  if (
    value.schemaVersion !== 1 ||
    !isString(value.eventId) ||
    !isString(value.requestId) ||
    !isString(value.teamId) ||
    !isString(value.teamSlug) ||
    !isString(value.route) ||
    !isString(value.environment) ||
    !["local", "sandbox", "staging", "production"].includes(
      value.environment,
    ) ||
    !isString(value.requestedModel) ||
    !isString(value.routingPolicy) ||
    !isString(value.startedAtIso) ||
    !isString(value.finishedAtIso) ||
    !isFiniteNumber(value.totalDurationMs) ||
    !isString(value.gatewayStatus) ||
    !GATEWAY_STATUSES.has(value.gatewayStatus as GatewayStatus) ||
    !isNullableString(value.finishReason) ||
    !isNullableString(value.errorCode) ||
    !isBoolean(value.streamed) ||
    !isString(value.cacheDecision) ||
    !CACHE_DECISIONS.has(value.cacheDecision as CacheDecision) ||
    !isBoolean(value.cacheEligible) ||
    !isRecord(value.redactionCounts) ||
    !isNullableNumber(value.promptTokens) ||
    !isNullableNumber(value.completionTokens) ||
    !isNullableNumber(value.totalTokens) ||
    !isNullableNumber(value.costMicroInr) ||
    !isBoolean(value.usagePending)
  ) {
    return null;
  }

  const redactionCounts: Partial<Record<RedactionCategory, number>> = {};
  for (const [k, v] of Object.entries(value.redactionCounts)) {
    if (!REDACTION_CATEGORIES.has(k as RedactionCategory)) return null;
    if (!isFiniteNumber(v) || v < 0) return null;
    redactionCounts[k as RedactionCategory] = Math.round(v);
  }

  let attempt: TraceEventV1["attempt"] = null;
  if (value.attempt !== null) {
    if (!isRecord(value.attempt)) return null;
    const rawAtt = value.attempt;
    if (
      !isString(rawAtt.attemptId) ||
      !isProviderId(rawAtt.provider) ||
      !isString(rawAtt.model) ||
      !isFiniteNumber(rawAtt.statusCode) ||
      !isFiniteNumber(rawAtt.durationMs) ||
      !isNullableNumber(rawAtt.timeToFirstTokenMs) ||
      !isString(rawAtt.outcome) ||
      !ATTEMPT_OUTCOMES.has(rawAtt.outcome as ProviderAttempt["outcome"]) ||
      !isNullableString(rawAtt.errorCode)
    ) {
      return null;
    }
    attempt = {
      attemptId: rawAtt.attemptId,
      provider: rawAtt.provider,
      model: rawAtt.model,
      statusCode: rawAtt.statusCode,
      durationMs: rawAtt.durationMs,
      timeToFirstTokenMs: rawAtt.timeToFirstTokenMs,
      outcome: rawAtt.outcome as ProviderAttempt["outcome"],
      errorCode: rawAtt.errorCode,
    };
  }

  return {
    schemaVersion: 1,
    eventId: value.eventId,
    requestId: value.requestId,
    teamId: value.teamId,
    teamSlug: value.teamSlug,
    route: value.route,
    environment: value.environment as TraceEventV1["environment"],
    requestedModel: value.requestedModel,
    routingPolicy: value.routingPolicy,
    startedAtIso: value.startedAtIso,
    finishedAtIso: value.finishedAtIso,
    totalDurationMs: value.totalDurationMs,
    gatewayStatus: value.gatewayStatus as GatewayStatus,
    finishReason: value.finishReason,
    errorCode: value.errorCode,
    streamed: value.streamed,
    cacheDecision: value.cacheDecision as CacheDecision,
    cacheEligible: value.cacheEligible,
    redactionCounts,
    promptTokens: value.promptTokens,
    completionTokens: value.completionTokens,
    totalTokens: value.totalTokens,
    costMicroInr: value.costMicroInr,
    usagePending: value.usagePending,
    attempt,
  };
}

function parseTraceEventAttempt(value: unknown): TraceEventAttempt | null {
  if (!isRecord(value)) return null;
  if (
    !isString(value.attemptId) ||
    !isFiniteNumber(value.ordinal) ||
    !isProviderId(value.provider) ||
    !isString(value.model) ||
    !isFiniteNumber(value.statusCode) ||
    !isFiniteNumber(value.durationMs) ||
    !isNullableNumber(value.timeToFirstTokenMs) ||
    !isString(value.outcome) ||
    !ATTEMPT_OUTCOMES.has(value.outcome as ProviderAttempt["outcome"]) ||
    !isNullableString(value.errorCode) ||
    !isBoolean(value.isFallback) ||
    !isBoolean(value.synthetic)
  ) {
    return null;
  }
  const outAtt: TraceEventAttempt = {
    attemptId: value.attemptId,
    ordinal: Math.round(value.ordinal),
    provider: value.provider,
    model: value.model,
    statusCode: Math.round(value.statusCode),
    durationMs: Math.max(0, Math.round(value.durationMs)),
    timeToFirstTokenMs: value.timeToFirstTokenMs,
    outcome: value.outcome as ProviderAttempt["outcome"],
    errorCode: value.errorCode,
    isFallback: value.isFallback,
    synthetic: value.synthetic,
  };
  if (
    isString(value.attemptKind) &&
    ATTEMPT_KINDS.has(value.attemptKind as AttemptKind)
  ) {
    outAtt.attemptKind = value.attemptKind as AttemptKind;
  }
  return outAtt;
}

export function parseTraceEventV2(value: unknown): TraceEventV2 | null {
  if (!isRecord(value)) return null;
  if (
    value.schemaVersion !== 2 ||
    !isString(value.eventId) ||
    !isString(value.requestId) ||
    !isString(value.teamId) ||
    !isString(value.teamSlug) ||
    !isString(value.route) ||
    !isString(value.environment) ||
    !["local", "sandbox", "staging", "production"].includes(
      value.environment,
    ) ||
    !isString(value.requestedModel) ||
    !isString(value.routingPolicy) ||
    !isNullableString(value.routingReason) ||
    !isString(value.startedAtIso) ||
    !isString(value.finishedAtIso) ||
    !isFiniteNumber(value.totalDurationMs) ||
    !isString(value.gatewayStatus) ||
    !GATEWAY_STATUSES.has(value.gatewayStatus as GatewayStatus) ||
    !isNullableString(value.finishReason) ||
    !isNullableString(value.errorCode) ||
    !isBoolean(value.streamed) ||
    !isBoolean(value.usedFallback) ||
    !(value.finalProvider === null || isProviderId(value.finalProvider)) ||
    !isString(value.cacheDecision) ||
    !CACHE_DECISIONS.has(value.cacheDecision as CacheDecision) ||
    !isBoolean(value.cacheEligible) ||
    !isRecord(value.redactionCounts) ||
    !isNullableNumber(value.promptTokens) ||
    !isNullableNumber(value.completionTokens) ||
    !isNullableNumber(value.totalTokens) ||
    !isNullableNumber(value.costMicroInr) ||
    !isBoolean(value.usagePending) ||
    !Array.isArray(value.attempts)
  ) {
    return null;
  }

  const redactionCounts: Partial<Record<RedactionCategory, number>> = {};
  for (const [k, v] of Object.entries(value.redactionCounts)) {
    if (!REDACTION_CATEGORIES.has(k as RedactionCategory)) return null;
    if (!isFiniteNumber(v) || v < 0) return null;
    redactionCounts[k as RedactionCategory] = Math.round(v);
  }

  const attempts: TraceEventAttempt[] = [];
  for (const rawAtt of value.attempts) {
    const parsed = parseTraceEventAttempt(rawAtt);
    if (!parsed) return null;
    attempts.push(parsed);
  }
  attempts.sort((a, b) => a.ordinal - b.ordinal || a.attemptId.localeCompare(b.attemptId));

  const outEvent: TraceEventV2 = {
    schemaVersion: 2,
    eventId: value.eventId,
    requestId: value.requestId,
    teamId: value.teamId,
    teamSlug: value.teamSlug,
    route: value.route,
    environment: value.environment as TraceEventV2["environment"],
    requestedModel: value.requestedModel,
    routingPolicy: value.routingPolicy,
    routingReason: value.routingReason,
    startedAtIso: value.startedAtIso,
    finishedAtIso: value.finishedAtIso,
    totalDurationMs: Math.max(0, Math.round(value.totalDurationMs)),
    gatewayStatus: value.gatewayStatus as GatewayStatus,
    finishReason: value.finishReason,
    errorCode: value.errorCode,
    streamed: value.streamed,
    usedFallback: value.usedFallback,
    finalProvider: value.finalProvider,
    cacheDecision: value.cacheDecision as CacheDecision,
    cacheEligible: value.cacheEligible,
    redactionCounts,
    promptTokens: value.promptTokens,
    completionTokens: value.completionTokens,
    totalTokens: value.totalTokens,
    costMicroInr: value.costMicroInr,
    usagePending: value.usagePending,
    attempts,
  };
  if (isString(value.costStatus) && COST_STATUSES.has(value.costStatus as CostStatus)) {
    outEvent.costStatus = value.costStatus as CostStatus;
  }
  if (isNullableString(value.routeKey)) {
    outEvent.routeKey = value.routeKey;
  }
  if (isNullableNumber(value.routeVersion)) {
    outEvent.routeVersion = value.routeVersion;
  }
  if (isNullableString(value.promptName)) {
    outEvent.promptName = value.promptName;
  }
  if (isNullableNumber(value.promptVersion)) {
    outEvent.promptVersion = value.promptVersion;
  }
  if (isNullableString(value.promptDigest)) {
    outEvent.promptDigest = value.promptDigest;
  }
  if (isNullableNumber(value.cacheSimilarity)) outEvent.cacheSimilarity = value.cacheSimilarity;
  if (isNullableNumber(value.cacheThreshold)) outEvent.cacheThreshold = value.cacheThreshold;
  if (isNullableNumber(value.cacheAgeMs)) outEvent.cacheAgeMs = value.cacheAgeMs;
  if (isNullableString(value.cacheExpiresAtIso)) outEvent.cacheExpiresAtIso = value.cacheExpiresAtIso;
  if (isNullableString(value.cacheReason)) outEvent.cacheReason = value.cacheReason;
  if (isNullableString(value.cacheSourceRevision)) outEvent.cacheSourceRevision = value.cacheSourceRevision;
  if (isNullableString(value.limitResetAtIso)) {
    outEvent.limitResetAtIso = value.limitResetAtIso;
  }
  if (
    isString(value.policyDecision) &&
    POLICY_DECISIONS.has(value.policyDecision as PolicyDecision)
  ) {
    outEvent.policyDecision = value.policyDecision as PolicyDecision;
  }
  if (isNullableString(value.policyCode)) {
    outEvent.policyCode = value.policyCode;
  }
  if (
    isString(value.schemaValidationStatus) &&
    SCHEMA_VALIDATION_STATUSES.has(
      value.schemaValidationStatus as SchemaValidationStatus,
    )
  ) {
    outEvent.schemaValidationStatus =
      value.schemaValidationStatus as SchemaValidationStatus;
  }
  if (isBoolean(value.repairAttempted)) {
    outEvent.repairAttempted = value.repairAttempted;
  }
  if (isNullableNumber(value.repairCostMicroInr)) {
    outEvent.repairCostMicroInr = value.repairCostMicroInr;
  }
  if (isNullableNumber(value.repairDurationMs)) {
    outEvent.repairDurationMs = value.repairDurationMs;
  }
  if (
    isString(value.finalValidationStatus) &&
    FINAL_VALIDATION_STATUSES.has(
      value.finalValidationStatus as FinalValidationStatus,
    )
  ) {
    outEvent.finalValidationStatus =
      value.finalValidationStatus as FinalValidationStatus;
  }
  return outEvent;
}

/**
 * Parses either TraceEventV1 (0 or 1 attempt) or TraceEventV2 (ordered attempts[])
 * and normalizes both to TraceEventV2 for unified downstream persistence.
 */
export function parseAndNormalizeTraceEvent(
  value: unknown,
): TraceEventV2 | null {
  const v2 = parseTraceEventV2(value);
  if (v2) return v2;

  const v1 = parseTraceEventV1(value);
  if (!v1) return null;

  return {
    schemaVersion: 2,
    eventId: v1.eventId,
    requestId: v1.requestId,
    teamId: v1.teamId,
    teamSlug: v1.teamSlug,
    route: v1.route,
    environment: v1.environment,
    requestedModel: v1.requestedModel,
    routingPolicy: v1.routingPolicy,
    routingReason: null,
    startedAtIso: v1.startedAtIso,
    finishedAtIso: v1.finishedAtIso,
    totalDurationMs: Math.max(0, Math.round(v1.totalDurationMs)),
    gatewayStatus: v1.gatewayStatus,
    finishReason: v1.finishReason,
    errorCode: v1.errorCode,
    streamed: v1.streamed,
    usedFallback: false,
    finalProvider: v1.attempt ? v1.attempt.provider : null,
    cacheDecision: v1.cacheDecision,
    cacheEligible: v1.cacheEligible,
    redactionCounts: v1.redactionCounts,
    promptTokens: v1.promptTokens,
    completionTokens: v1.completionTokens,
    totalTokens: v1.totalTokens,
    costMicroInr: v1.costMicroInr,
    usagePending: v1.usagePending,
    attempts: v1.attempt
      ? [
          {
            attemptId: v1.attempt.attemptId,
            ordinal: 1,
            provider: v1.attempt.provider,
            model: v1.attempt.model,
            statusCode: v1.attempt.statusCode,
            durationMs: Math.max(0, Math.round(v1.attempt.durationMs)),
            timeToFirstTokenMs: v1.attempt.timeToFirstTokenMs,
            outcome: v1.attempt.outcome,
            errorCode: v1.attempt.errorCode,
            isFallback: false,
            synthetic: false,
          },
        ]
      : [],
  };
}
