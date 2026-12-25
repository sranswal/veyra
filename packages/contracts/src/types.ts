export type GatewayStatus = "delivered" | "error" | "interrupted";

export type CostStatus = "settled" | "pending" | "unpriced" | "confirmed_zero";

export type AttemptKind = "primary" | "retry" | "fallback" | "repair";

export type PolicyDecision = "allowed" | "blocked_topic";

export type SchemaValidationStatus =
  | "not_requested"
  | "valid"
  | "invalid_repaired"
  | "invalid_failed"
  | "refused"
  | "interrupted"
  | "skipped_error";

export type FinalValidationStatus =
  | "not_requested"
  | "valid"
  | "invalid"
  | "refused"
  | "interrupted"
  | "skipped";

export type RoutingPolicyId =
  | "default"
  | "cheapest"
  | "fastest"
  | "best_quality";

export type OutcomeVerdict = "verified" | "failed_verification" | "unverified";

export type CacheDecision =
  | "hit"
  | "miss"
  | "bypassed_tool_call"
  | "bypassed_pii"
  | "bypassed_disabled"
  | "bypassed_ineligible"
  | "cache_unavailable";

/**
 * Canonical lowercase provider identifiers used internally across services and APIs.
 * Live Milestone 02 deployments use "openai" and "groq"; "gemini" is retained for
 * historical Milestone 01 offline sample fixtures.
 */
export type ProviderId = "openai" | "groq" | "gemini";

export const LIVE_PROVIDER_IDS: readonly ProviderId[] = ["openai", "groq"];

export type RedactionCategory = "phone" | "email" | "aadhaar" | "pan";

export interface RedactionSummaryItem {
  category: RedactionCategory;
  count: number;
  label: string;
}

export interface ProviderAttempt {
  id: string;
  /** 1-based execution ordinal (optional for legacy v1 records). */
  ordinal?: number;
  /** Semantic execution role distinguishing primary, transport retry, fallback, and schema repair. */
  attemptKind?: AttemptKind;
  provider: ProviderId;
  model: string;
  statusCode: number;
  durationMs: number;
  timeToFirstTokenMs?: number;
  isFallback: boolean;
  /** True for request-scoped chaos/injected failures that skipped upstream. */
  synthetic?: boolean;
  outcome: "ok" | "transient_error" | "timeout" | "interrupted" | "client_error";
  note?: string;
}

export interface ToolEvidence {
  toolName: string;
  rawResultValue: string;
  summary: string;
  detailText: string;
  claimedQuote?: string;
  ledgerStatus: string;
}

export interface TraceRecord {
  id: string;
  sessionId: string;
  teamId?: string;
  team: string;
  environment: "Local" | "Sandbox" | "Staging" | "Production";
  route: string;
  /** Optional named route key pinned on this request (null for legacy traces). */
  routeKey?: string | null;
  /** Optional immutable route snapshot version pinned for this request (including retries/repair). */
  routeVersion?: number | null;
  title: string;
  shortLabel: string;
  /** Null when prompt versioning metadata is unavailable (never default to a fake version). */
  promptName: string | null;
  promptVersion: string | null;
  promptDigest?: string | null;
  timestampIst: string;
  timeOnlyIst: string;
  isoTimestamp: string;
  routingPolicy: string;
  /** Sanitized human-readable explanation of why the route/model was chosen. */
  routingReason?: string;
  gatewayStatus: GatewayStatus;
  gatewayStatusDetail: string;
  totalDurationMs: number;
  /** May be empty when the request failed or was rejected before any provider call. */
  attempts: readonly ProviderAttempt[];
  usedFallback: boolean;
  /** Null when no provider attempt was executed. */
  finalProvider: ProviderId | null;
  model: string | null;
  streamed: boolean;
  finishReason: string | null;
  errorCode: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  /** Authoritative charge in integer micro-INR (1 INR = 1,000,000 micro-INR), or null when pending/unpriced. */
  costMicroInr: number | null;
  usagePending: boolean;
  costStatus?: CostStatus;
  limitResetAtIso?: string | null;
  policyDecision?: PolicyDecision;
  policyCode?: string | null;
  schemaValidationStatus?: SchemaValidationStatus;
  repairAttempted?: boolean;
  repairCostMicroInr?: number | null;
  repairDurationMs?: number | null;
  finalValidationStatus?: FinalValidationStatus;
  redactedCategories: readonly RedactionSummaryItem[];
  cacheDecision: CacheDecision;
  cacheEligible: boolean;
  cacheSimilarity?: number | null;
  cacheThreshold?: number | null;
  cacheAgeMs?: number | null;
  cacheExpiresAtIso?: string | null;
  cacheReason?: string | null;
  cacheSourceRevision?: string | null;
  outcomeVerdict: OutcomeVerdict;
  outcomeLabel: string;
  outcomeHeadline: string;
  outcomeSummary: string;
  toolEvidence?: ToolEvidence;
  routingPrivacySummary: string;
  /** Explicitly marks synthetic fixture data; never true for live measurements. */
  isSyntheticFixture: boolean;
  localeNote?: string;
}

export type ActivityStatusFilter =
  | "all"
  | "failed_verification"
  | "verified"
  | "unverified"
  | "fallback"
  | "gateway_error";

export interface ActivityFilter {
  status: ActivityStatusFilter;
  provider: "all" | ProviderId;
  fallbackOnly: boolean;
}

export interface ActivityWindow {
  teamLabel: string;
  routeLabel: string;
  intervalLabel: string;
  environmentLabel: string;
  /** Null when no prompt pointer metadata exists in live mode. */
  promptVersionLabel: string | null;
  availableProviders: readonly ProviderId[];
  coverageLabel: string | null;
  isTruncated?: boolean;
  /** Opaque next-page cursor for cross-team or paginated activity reads. */
  nextCursor?: string | null;
  /** Total matching requests before pagination (when provided by server). */
  totalCount?: number;
  isSampleData: boolean;
  requests: readonly TraceRecord[];
  lastUpdatedIso: string;
}

export interface ActivityMetrics {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  finalGatewayErrors: number;
  totalMicroInr: number;
  pendingUsageCount: number;
  pricedCount: number;
  eligibleCacheLookups: number;
  cacheHits: number;
  fallbackSuccessCount: number;
}

export type DataSourceMode = "sample" | "live" | "unconfigured";

export interface ActivityDataResult {
  mode: DataSourceMode;
  window: ActivityWindow | null;
}

export interface TraceLookupResult {
  mode: DataSourceMode;
  trace: TraceRecord | null;
  windowMeta: Pick<
    ActivityWindow,
    | "teamLabel"
    | "routeLabel"
    | "intervalLabel"
    | "environmentLabel"
    | "isSampleData"
  > | null;
}

/**
 * Sanitized allowlisted trace event emitted asynchronously from gateway to Redis Streams.
 * Must NEVER contain raw Authorization headers, API keys, prompts, completions or tool payloads.
 */
export interface TraceEventAttempt {
  attemptId: string;
  ordinal: number;
  provider: ProviderId;
  model: string;
  statusCode: number;
  durationMs: number;
  timeToFirstTokenMs: number | null;
  outcome: ProviderAttempt["outcome"];
  errorCode: string | null;
  isFallback: boolean;
  synthetic: boolean;
  attemptKind?: AttemptKind;
}

/**
 * Legacy v1 trace event (0 or 1 attempt). Kept for backward compatibility.
 */
export interface TraceEventV1 {
  schemaVersion: 1;
  eventId: string;
  requestId: string;
  teamId: string;
  teamSlug: string;
  route: string;
  environment: "local" | "sandbox" | "staging" | "production";
  requestedModel: string;
  routingPolicy: string;
  startedAtIso: string;
  finishedAtIso: string;
  totalDurationMs: number;
  gatewayStatus: GatewayStatus;
  finishReason: string | null;
  errorCode: string | null;
  streamed: boolean;
  cacheDecision: CacheDecision;
  cacheEligible: boolean;
  cacheSimilarity?: number | null;
  cacheThreshold?: number | null;
  cacheAgeMs?: number | null;
  cacheExpiresAtIso?: string | null;
  cacheReason?: string | null;
  cacheSourceRevision?: string | null;
  redactionCounts: Partial<Record<RedactionCategory, number>>;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  costMicroInr: number | null;
  usagePending: boolean;
  attempt: {
    attemptId: string;
    provider: ProviderId;
    model: string;
    statusCode: number;
    durationMs: number;
    timeToFirstTokenMs: number | null;
    outcome: ProviderAttempt["outcome"];
    errorCode: string | null;
  } | null;
}

/**
 * Multi-attempt v2 trace event. One event represents one terminal gateway request
 * regardless of how many ordered provider attempts occurred.
 */
export interface TraceEventV2 {
  schemaVersion: 2;
  eventId: string;
  requestId: string;
  teamId: string;
  teamSlug: string;
  route: string;
  routeKey?: string | null;
  routeVersion?: number | null;
  promptName?: string | null;
  promptVersion?: number | null;
  promptDigest?: string | null;
  environment: "local" | "sandbox" | "staging" | "production";
  requestedModel: string;
  routingPolicy: string;
  routingReason: string | null;
  startedAtIso: string;
  finishedAtIso: string;
  totalDurationMs: number;
  gatewayStatus: GatewayStatus;
  finishReason: string | null;
  errorCode: string | null;
  streamed: boolean;
  usedFallback: boolean;
  finalProvider: ProviderId | null;
  cacheDecision: CacheDecision;
  cacheEligible: boolean;
  cacheSimilarity?: number | null;
  cacheThreshold?: number | null;
  cacheAgeMs?: number | null;
  cacheExpiresAtIso?: string | null;
  cacheReason?: string | null;
  cacheSourceRevision?: string | null;
  redactionCounts: Partial<Record<RedactionCategory, number>>;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  costMicroInr: number | null;
  usagePending: boolean;
  costStatus?: CostStatus;
  limitResetAtIso?: string | null;
  policyDecision?: PolicyDecision;
  policyCode?: string | null;
  schemaValidationStatus?: SchemaValidationStatus;
  repairAttempted?: boolean;
  repairCostMicroInr?: number | null;
  repairDurationMs?: number | null;
  finalValidationStatus?: FinalValidationStatus;
  attempts: readonly TraceEventAttempt[];
}

export type AnyTraceEvent = TraceEventV1 | TraceEventV2;

export interface ApiErrorEnvelope {
  error: {
    message: string;
    type: string;
    code: string;
    request_id?: string;
  };
}
