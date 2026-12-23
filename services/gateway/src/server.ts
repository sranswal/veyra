import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import {
  normalizeProviderId,
  type ApiErrorEnvelope,
  type CostStatus,
  type ProviderId,
  type TraceEventAttempt,
  type TraceEventV2,
} from "@veyra/contracts";
import {
  IncrementalSseParser,
  StreamAccumulator,
  type ChatCompletionRequest,
  type ParsedSseEvent,
  type ProviderAdapter,
} from "@veyra/provider-adapters";
import {
  computeCostMicroInr,
  createMemoryBudgetLedger,
  estimateConservativeTokens,
  type BudgetLedger,
  type PriceRevision,
  type ReservationHandle,
} from "./accounting.js";
import { extractBearerToken, type KeyAuthenticator } from "./auth.js";
import {
  buildBreakerKey,
  createMemoryCircuitBreaker,
  type CircuitBreaker,
} from "./breaker.js";
import {
  computeBackoffWithJitterMs,
  systemClock,
  type Clock,
} from "./clock.js";
import type { EvalTeamProvisioner } from "./evalTeams.js";
import { createMemoryRateLimiter, type RateLimiter } from "./rateLimiter.js";
import { redactPayload, UnsupportedContentError } from "./redact.js";
import {
  planRoute,
  type RouteCandidate,
  type RoutingPolicy,
} from "./routePlanner.js";
import type { NonBlockingTraceBuffer } from "./traceBuffer.js";
import { RollingTtftTracker } from "./ttftTracker.js";

export interface GatewayDeps {
  authenticator: KeyAuthenticator;
  adapters: Partial<Record<ProviderId, ProviderAdapter>>;
  traceBuffer: NonBlockingTraceBuffer;
  circuitBreaker?: CircuitBreaker;
  rateLimiter?: RateLimiter;
  budgetLedger?: BudgetLedger;
  evalTeamProvisioner?: EvalTeamProvisioner;
  ttftTracker?: RollingTtftTracker;
  clock?: Clock;
  evalEnabled?: boolean;
  maxBodyBytes?: number;
  /** Shared absolute request deadline including backoff. Default 30,000 ms. */
  requestTimeoutMs?: number;
  /** Time allowed per attempt to connect, receive headers, and emit first valid chunk. Heartbeats do not reset it. Default 5,000 ms. */
  firstEventTimeoutMs?: number;
  /** Post-commit inactivity timeout between consecutive chunks. Default 10,000 ms. */
  idleTimeoutMs?: number;
  /** Default completion cap enforced on capped routes when caller omits max_tokens. Default 512. */
  defaultMaxCompletionTokens?: number;
  /** Fallback policy used only when a team route snapshot omits policy. */
  defaultPolicy?: RoutingPolicy;
  /** Optional candidate enrichment (capabilities, approved quality score, credentialPool). */
  candidateMetadata?: Partial<
    Record<
      string,
      Pick<
        RouteCandidate,
        | "capabilities"
        | "configuredCostMicroInrPer1k"
        | "recentHealthyTtftMs"
        | "approvedQualityScore"
        | "credentialPool"
      >
    >
  >;
}

const chatRequestSchema = z.looseObject({
  model: z.string().min(1).max(200),
  messages: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
  stream: z.boolean().optional(),
  tools: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  tool_choice: z.unknown().optional(),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().min(1).max(32768).optional(),
  top_p: z.number().min(0).max(1).optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
});

const evalTeamSchema = z
  .object({
    rpm: z.number().int().min(1).max(10_000).optional(),
    budget_inr: z.number().min(0).max(1_000_000).optional(),
    blocked_topics: z.array(z.string().min(1).max(200)).max(100).optional(),
  })
  .strict();

function sendError(
  reply: {
    code: (s: number) => {
      header: (k: string, v: string) => {
        send: (body: ApiErrorEnvelope & { reset_at?: string }) => unknown;
      };
    };
    header: (k: string, v: string) => unknown;
  },
  status: number,
  requestId: string,
  code: string,
  type: string,
  message: string,
  extra?: { retryAfterSeconds?: number; resetAtIso?: string },
) {
  if (extra?.retryAfterSeconds !== undefined) {
    reply.header("retry-after", String(extra.retryAfterSeconds));
  }
  const payload: ApiErrorEnvelope & { reset_at?: string } = {
    error: {
      message,
      type,
      code,
      request_id: requestId,
    },
    ...(extra?.resetAtIso ? { reset_at: extra.resetAtIso } : {}),
  };
  return reply.code(status).header("x-request-id", requestId).send(payload);
}

function parseChaosFailProvider(
  headerValue: string | string[] | undefined,
  evalEnabled: boolean,
): ProviderId | null {
  if (!evalEnabled || !headerValue) return null;
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return null;
  const match = /^\s*fail-provider\s*=\s*([a-z0-9_-]+)\s*$/i.exec(raw);
  if (!match?.[1]) return null;
  return normalizeProviderId(match[1]);
}

function isForwardableSseEvent(event: ParsedSseEvent): boolean {
  if (event.isDone) return false;
  try {
    const parsed = JSON.parse(event.data) as unknown;
    if (typeof parsed !== "object" || parsed === null) return false;
    const choices = (parsed as Record<string, unknown>).choices;
    return Array.isArray(choices) && choices.length > 0;
  } catch {
    return false;
  }
}

export function buildGatewayServer(deps: GatewayDeps): FastifyInstance {
  const maxBodyBytes = deps.maxBodyBytes ?? 262_144;
  const requestTimeoutMs = deps.requestTimeoutMs ?? 30_000;
  const firstEventTimeoutMs = deps.firstEventTimeoutMs ?? 5_000;
  const idleTimeoutMs = deps.idleTimeoutMs ?? 10_000;
  const defaultMaxCompletionTokens = deps.defaultMaxCompletionTokens ?? 512;
  const clock = deps.clock ?? systemClock;
  const evalEnabled = deps.evalEnabled ?? false;
  const breaker = deps.circuitBreaker ?? createMemoryCircuitBreaker(clock);
  const rateLimiter = deps.rateLimiter ?? createMemoryRateLimiter(clock);
  const budgetLedger = deps.budgetLedger ?? createMemoryBudgetLedger(clock, []);
  const ttftTracker = deps.ttftTracker ?? new RollingTtftTracker();
  const configuredProviders = new Set<ProviderId>(
    Object.keys(deps.adapters) as ProviderId[],
  );

  // Allowlisted metadata-only logging; never log headers, authorization or bodies.
  const app = Fastify({
    bodyLimit: maxBodyBytes,
    logger: false,
  });

  app.get("/healthz", () => ({
    status: "ok",
    service: "gateway",
    configuredProviders: Array.from(configuredProviders),
    evalHooksEnabled: evalEnabled,
    tracePipeline: deps.traceBuffer.getStats(),
  }));

  app.get("/api/eval/providers", (_request, reply) => {
    if (!evalEnabled) {
      return reply.code(404).send({
        error: {
          message: "Eval endpoint is disabled.",
          type: "not_found_error",
          code: "eval_disabled",
        },
      });
    }
    return reply.code(200).send({
      providers: Array.from(configuredProviders),
    });
  });

  // Exact evaluation team provisioning contract behind TOMATO_EVAL_ENABLED=true.
  app.post("/api/eval/team", async (request, reply) => {
    if (!evalEnabled) {
      return reply.code(404).send({
        error: {
          message: "Eval endpoint is disabled.",
          type: "not_found_error",
          code: "eval_disabled",
        },
      });
    }
    if (!deps.evalTeamProvisioner) {
      return reply.code(503).send({
        error: {
          message: "Evaluation team provisioning is not configured.",
          type: "server_error",
          code: "eval_provisioning_unavailable",
        },
      });
    }

    const rawBody: unknown =
      request.body === undefined || request.body === null || request.body === ""
        ? {}
        : request.body;

    const parsed = evalTeamSchema.safeParse(rawBody);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          message:
            "Invalid evaluation team parameters. Expected optional positive rpm, non-negative finite budget_inr, and string array blocked_topics.",
          type: "invalid_request_error",
          code: "invalid_eval_team_request",
        },
      });
    }

    const created = await deps.evalTeamProvisioner.createEvalTeam({
      rpm: parsed.data.rpm,
      budgetInr: parsed.data.budget_inr,
      blockedTopics: parsed.data.blocked_topics,
    });

    // Return strictly {"api_key":"..."} per contract (never log the key).
    return reply.code(200).send({ api_key: created.apiKey });
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    const requestId = `req_${randomUUID()}`;
    const startedAtIso = new Date(clock.now()).toISOString();
    const startClockMs = clock.now();
    const deadlineMs = startClockMs + requestTimeoutMs;

    reply.header("x-request-id", requestId);

    const rawToken = extractBearerToken(request.headers.authorization);
    if (!rawToken) {
      return sendError(
        reply,
        401,
        requestId,
        "invalid_api_key",
        "authentication_error",
        "Missing or malformed Authorization Bearer token.",
      );
    }

    const identity = await deps.authenticator.authenticate(rawToken);
    if (!identity) {
      return sendError(
        reply,
        401,
        requestId,
        "invalid_api_key",
        "authentication_error",
        "API key is invalid or revoked.",
      );
    }

    const envName: TraceEventV2["environment"] =
      identity.environment === "production" ||
      identity.environment === "staging" ||
      identity.environment === "sandbox"
        ? identity.environment
        : "local";

    const parsedBody = chatRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        environment: envName,
        requestedModel: "unknown",
        routingPolicy: "validation_failed",
        routingReason: "Request body validation failed before routing.",
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: "error",
        finishReason: null,
        errorCode: "invalid_request_body",
        streamed: false,
        usedFallback: false,
        finalProvider: null,
        cacheDecision: "bypassed_disabled",
        cacheEligible: false,
        redactionCounts: {},
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: 0,
        usagePending: false,
        costStatus: "confirmed_zero",
        limitResetAtIso: null,
        attempts: [],
      });
      return sendError(
        reply,
        400,
        requestId,
        "invalid_request_body",
        "invalid_request_error",
        "Request body must contain a non-empty model string and messages array.",
      );
    }

    const bodyData = parsedBody.data;
    const requestedModel = bodyData.model;
    const wantsStream = bodyData.stream === true;
    const hasTools = Array.isArray(bodyData.tools) && bodyData.tools.length > 0;

    // 1. Atomic rolling 60s per-key RPM check (1 charge per external request; fail closed on storage error).
    const rpmLimit = identity.rpmLimit ?? null;
    if (rpmLimit !== null) {
      let rpmResult;
      try {
        rpmResult = await rateLimiter.admit(identity.keyId, rpmLimit, requestId);
      } catch {
        deps.traceBuffer.tryOffer({
          schemaVersion: 2,
          eventId: `evt_${randomUUID()}`,
          requestId,
          teamId: identity.teamId,
          teamSlug: identity.teamSlug,
          route: "/v1/chat/completions",
          environment: envName,
          requestedModel,
          routingPolicy: "rate_limiter_error",
          routingReason: "Rate limiter unavailable; failed closed.",
          startedAtIso,
          finishedAtIso: new Date(clock.now()).toISOString(),
          totalDurationMs: Math.max(0, clock.now() - startClockMs),
          gatewayStatus: "error",
          finishReason: null,
          errorCode: "rate_limiter_unavailable",
          streamed: wantsStream,
          usedFallback: false,
          finalProvider: null,
          cacheDecision: "bypassed_disabled",
          cacheEligible: false,
          redactionCounts: {},
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          costMicroInr: 0,
          usagePending: false,
          costStatus: "confirmed_zero",
          limitResetAtIso: null,
          attempts: [],
        });
        return sendError(
          reply,
          503,
          requestId,
          "rate_limiter_unavailable",
          "server_error",
          "Rate limiter storage is unavailable; request rejected safely.",
        );
      }

      if (!rpmResult.allowed) {
        deps.traceBuffer.tryOffer({
          schemaVersion: 2,
          eventId: `evt_${randomUUID()}`,
          requestId,
          teamId: identity.teamId,
          teamSlug: identity.teamSlug,
          route: "/v1/chat/completions",
          environment: envName,
          requestedModel,
          routingPolicy: "rate_limited",
          routingReason: `Key RPM limit (${rpmLimit}/min) exceeded.`,
          startedAtIso,
          finishedAtIso: new Date(clock.now()).toISOString(),
          totalDurationMs: Math.max(0, clock.now() - startClockMs),
          gatewayStatus: "error",
          finishReason: null,
          errorCode: "rate_limit_exceeded_rpm",
          streamed: wantsStream,
          usedFallback: false,
          finalProvider: null,
          cacheDecision: "bypassed_disabled",
          cacheEligible: false,
          redactionCounts: {},
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          costMicroInr: 0,
          usagePending: false,
          costStatus: "confirmed_zero",
          limitResetAtIso: rpmResult.resetAtIso,
          attempts: [],
        });
        return sendError(
          reply,
          429,
          requestId,
          "rate_limit_exceeded_rpm",
          "rate_limit_error",
          `Per-key rate limit of ${rpmLimit} requests per minute exceeded.`,
          {
            retryAfterSeconds: rpmResult.retryAfterSeconds,
            resetAtIso: rpmResult.resetAtIso,
          },
        );
      }
    }

    // 2. Redact nested PII before any external call.
    let redactedRequest: ChatCompletionRequest;
    let redactionCounts: TraceEventV2["redactionCounts"] = {};
    let totalRedacted = 0;

    try {
      const redaction = redactPayload(bodyData);
      redactedRequest = redaction.redacted as ChatCompletionRequest;
      redactionCounts = redaction.counts;
      totalRedacted = redaction.totalRedacted;
    } catch (err) {
      const isUnsupported = err instanceof UnsupportedContentError;
      const code = isUnsupported
        ? "unsupported_content_type"
        : "redaction_error";
      const message = isUnsupported
        ? err.message
        : "Request payload could not be safely processed for redaction.";

      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        environment: envName,
        requestedModel,
        routingPolicy: "rejected_pre_provider",
        routingReason: "Rejected during PII redaction check.",
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: "error",
        finishReason: null,
        errorCode: code,
        streamed: wantsStream,
        usedFallback: false,
        finalProvider: null,
        cacheDecision: "bypassed_disabled",
        cacheEligible: false,
        redactionCounts: {},
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: 0,
        usagePending: false,
        costStatus: "confirmed_zero",
        limitResetAtIso: null,
        attempts: [],
      });

      return sendError(
        reply,
        400,
        requestId,
        code,
        "invalid_request_error",
        message,
      );
    }

    const cacheDecision: TraceEventV2["cacheDecision"] = hasTools
      ? "bypassed_tool_call"
      : totalRedacted > 0
        ? "bypassed_pii"
        : "bypassed_disabled";

    // 3. Build candidate list from authenticated team's route snapshot + prices + measured TTFT.
    const rawCandidates: RouteCandidate[] = [];
    const pricesByCandidate = new Map<string, PriceRevision | null>();
    const seen = new Set<string>();

    const pushCandidate = async (provider: ProviderId, model: string) => {
      const id = `${provider}:${model}`;
      if (seen.has(id)) return;
      seen.add(id);
      const meta = deps.candidateMetadata?.[id];
      let price: PriceRevision | null = null;
      try {
        price = await budgetLedger.getPriceRevision(provider, model);
      } catch {
        price = null;
      }
      pricesByCandidate.set(id, price);

      const measuredTtft = ttftTracker.getMedianMs(provider, model);
      const ttftForRanking = measuredTtft ?? meta?.recentHealthyTtftMs;
      const costForRanking =
        price !== null
          ? price.promptMicroInrPer1k + price.completionMicroInrPer1k
          : meta?.configuredCostMicroInrPer1k;

      const candidate: RouteCandidate = {
        provider,
        model,
        priority: rawCandidates.length,
        ...(meta?.capabilities ? { capabilities: meta.capabilities } : {}),
        ...(meta?.credentialPool ? { credentialPool: meta.credentialPool } : {}),
        ...(typeof costForRanking === "number"
          ? { configuredCostMicroInrPer1k: costForRanking }
          : {}),
        ...(typeof ttftForRanking === "number"
          ? { recentHealthyTtftMs: ttftForRanking }
          : {}),
        ...(typeof meta?.approvedQualityScore === "number"
          ? { approvedQualityScore: meta.approvedQualityScore }
          : {}),
      };
      rawCandidates.push(candidate);
    };

    await pushCandidate(identity.defaultProvider, identity.defaultModel);
    for (const entry of identity.allowedModels) {
      await pushCandidate(entry.provider, entry.model);
    }

    const effectivePolicy: RoutingPolicy =
      identity.policy ?? deps.defaultPolicy ?? "default";

    const plan = planRoute({
      requestedModel,
      policy: effectivePolicy,
      candidates: rawCandidates,
      configuredProviders,
      requiresTools: hasTools,
      requiresStream: wantsStream,
    });

    if (plan.selected.length === 0) {
      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        environment: envName,
        requestedModel,
        routingPolicy: plan.policy,
        routingReason: plan.reason,
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: "error",
        finishReason: null,
        errorCode: "no_compatible_provider",
        streamed: wantsStream,
        usedFallback: false,
        finalProvider: null,
        cacheDecision,
        cacheEligible: false,
        redactionCounts,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: 0,
        usagePending: false,
        costStatus: "confirmed_zero",
        limitResetAtIso: null,
        attempts: [],
      });

      return sendError(
        reply,
        503,
        requestId,
        "no_compatible_provider",
        "server_error",
        plan.reason,
      );
    }

    // 4. Atomic team budget reservation (short transaction, never spans network I/O).
    const tokenLimit = identity.tokenBudget ?? null;
    const microInrLimit = identity.budgetMicroInr ?? null;
    const hasBudgetCap = tokenLimit !== null || microInrLimit !== null;
    const maxCompletionTokens =
      bodyData.max_tokens ?? defaultMaxCompletionTokens;

    const outboundBase: ChatCompletionRequest = {
      ...redactedRequest,
      ...(hasBudgetCap ? { max_tokens: maxCompletionTokens } : {}),
    };

    const primaryCandidate = plan.selected[0];
    const primaryPrice = primaryCandidate
      ? pricesByCandidate.get(
          `${primaryCandidate.provider}:${primaryCandidate.model}`,
        ) ?? null
      : null;

    // Missing pricing on an INR-capped route must FAIL CLOSED (never grant free traffic).
    if (microInrLimit !== null && microInrLimit > 0 && !primaryPrice) {
      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        environment: envName,
        requestedModel,
        routingPolicy: plan.policy,
        routingReason: "Missing authoritative price revision for INR-capped route.",
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: "error",
        finishReason: null,
        errorCode: "pricing_unavailable",
        streamed: wantsStream,
        usedFallback: false,
        finalProvider: null,
        cacheDecision,
        cacheEligible: false,
        redactionCounts,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: null,
        usagePending: true,
        costStatus: "unpriced",
        limitResetAtIso: null,
        attempts: [],
      });
      return sendError(
        reply,
        503,
        requestId,
        "pricing_unavailable",
        "server_error",
        "Pricing revision is missing for this INR-capped route; request rejected safely.",
      );
    }

    const estimate = estimateConservativeTokens({
      messages: outboundBase.messages,
      tools: outboundBase.tools,
      maxCompletionTokens,
    });
    const estimatedMicroInr = primaryPrice
      ? computeCostMicroInr({
          promptTokens: estimate.estimatedPromptTokens,
          completionTokens: estimate.maxCompletionTokens,
          price: primaryPrice,
        })
      : 0;

    let reservation: ReservationHandle;
    try {
      const reserveRes = await budgetLedger.reserve({
        teamId: identity.teamId,
        requestId,
        tokenLimit,
        microInrLimit,
        estimatedTokens: estimate.totalCeiling,
        estimatedMicroInr,
      });

      if (!reserveRes.allowed) {
        deps.traceBuffer.tryOffer({
          schemaVersion: 2,
          eventId: `evt_${randomUUID()}`,
          requestId,
          teamId: identity.teamId,
          teamSlug: identity.teamSlug,
          route: "/v1/chat/completions",
          environment: envName,
          requestedModel,
          routingPolicy: plan.policy,
          routingReason: reserveRes.message,
          startedAtIso,
          finishedAtIso: new Date(clock.now()).toISOString(),
          totalDurationMs: Math.max(0, clock.now() - startClockMs),
          gatewayStatus: "error",
          finishReason: null,
          errorCode: reserveRes.code,
          streamed: wantsStream,
          usedFallback: false,
          finalProvider: null,
          cacheDecision,
          cacheEligible: false,
          redactionCounts,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          costMicroInr: 0,
          usagePending: false,
          costStatus: "confirmed_zero",
          limitResetAtIso: reserveRes.resetAtIso,
          attempts: [],
        });
        return sendError(
          reply,
          429,
          requestId,
          reserveRes.code,
          "rate_limit_error",
          reserveRes.message,
          {
            retryAfterSeconds: reserveRes.retryAfterSeconds,
            resetAtIso: reserveRes.resetAtIso,
          },
        );
      }
      reservation = reserveRes.reservation;
    } catch {
      return sendError(
        reply,
        503,
        requestId,
        "budget_ledger_unavailable",
        "server_error",
        "Budget accounting ledger is unavailable; request rejected safely.",
      );
    }

    const chaosFailProvider = parseChaosFailProvider(
      request.headers["x-tomato-chaos"],
      evalEnabled,
    );

    const callerAbort = new AbortController();
    const isCallerAborted = (): boolean => callerAbort.signal.aborted;
    const onClientClose = () => {
      if (!reply.raw.writableEnded) {
        callerAbort.abort(new DOMException("Client disconnected", "AbortError"));
      }
    };
    request.raw.on("aborted", onClientClose);
    reply.raw.on("close", onClientClose);

    const cleanupClientListeners = () => {
      request.raw.off("aborted", onClientClose);
      reply.raw.off("close", onClientClose);
    };

    const recordedAttempts: TraceEventAttempt[] = [];
    const maxTotalAttempts = 3;
    let lastErrorStatus = 502;
    let lastErrorCode = "all_providers_failed";
    let lastErrorMessage = "All compatible providers failed.";
    let aggregatedCostMicroInr: number | null = 0;
    let anyPending = false;
    let anyUnpriced = false;

    const breakerState = { emitted: false };
    const emitTerminalEvent = (params: {
      gatewayStatus: TraceEventV2["gatewayStatus"];
      finishReason: string | null;
      errorCode: string | null;
      finalProvider: ProviderId | null;
      promptTokens: number | null;
      completionTokens: number | null;
      totalTokens: number | null;
    }) => {
      if (breakerState.emitted) return;
      breakerState.emitted = true;

      const usedFallback =
        params.gatewayStatus === "delivered" &&
        primaryCandidate !== undefined &&
        params.finalProvider !== null &&
        params.finalProvider !== primaryCandidate.provider;

      const costStatus: CostStatus = anyPending
        ? "pending"
        : anyUnpriced
          ? "unpriced"
          : (aggregatedCostMicroInr ?? 0) === 0
            ? "confirmed_zero"
            : "settled";

      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        environment: envName,
        requestedModel,
        routingPolicy: plan.policy,
        routingReason: plan.reason,
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: params.gatewayStatus,
        finishReason: params.finishReason,
        errorCode: params.errorCode,
        streamed: wantsStream,
        usedFallback,
        finalProvider: params.finalProvider,
        cacheDecision,
        cacheEligible: false,
        redactionCounts,
        promptTokens: params.promptTokens,
        completionTokens: params.completionTokens,
        totalTokens: params.totalTokens,
        costMicroInr: anyPending || anyUnpriced ? null : aggregatedCostMicroInr,
        usagePending: anyPending,
        costStatus,
        limitResetAtIso: null,
        attempts: recordedAttempts,
      });
    };

    const recordSettlement = (s: {
      status: "settled" | "pending" | "unpriced" | "not_billable";
      costMicroInr: number | null;
    }) => {
      if (s.status === "pending") {
        anyPending = true;
      } else if (s.status === "unpriced") {
        anyUnpriced = true;
      } else if (s.status === "settled" && s.costMicroInr !== null) {
        aggregatedCostMicroInr = (aggregatedCostMicroInr ?? 0) + s.costMicroInr;
      }
    };

    try {
      for (let idx = 0; idx < plan.selected.length; idx += 1) {
        if (recordedAttempts.length >= maxTotalAttempts) break;
        const candidate = plan.selected[idx];
        if (!candidate) continue;

        const hasBackup = idx < plan.selected.length - 1;
        const adapter = deps.adapters[candidate.provider];
        if (!adapter) continue;
        const candidatePrice =
          pricesByCandidate.get(`${candidate.provider}:${candidate.model}`) ??
          null;

        // Chaos hook: request-scoped synthetic failure; zero charge, zero breaker impact.
        if (chaosFailProvider === candidate.provider) {
          const attemptId = `att_${randomUUID()}`;
          await budgetLedger.settleAttempt({
            attemptId,
            reservationId: reservation.id,
            teamId: identity.teamId,
            requestId,
            periodKey: reservation.periodKey,
            provider: candidate.provider,
            model: candidate.model,
            price: candidatePrice,
            promptTokens: null,
            completionTokens: null,
            totalTokens: null,
            billable: false,
            uncertainOrMissingUsage: false,
          });
          recordedAttempts.push({
            attemptId,
            ordinal: recordedAttempts.length + 1,
            provider: candidate.provider,
            model: candidate.model,
            statusCode: 503,
            durationMs: 0,
            timeToFirstTokenMs: null,
            outcome: "transient_error",
            errorCode: "chaos_injected_failure",
            isFallback: idx > 0,
            synthetic: true,
          });
          lastErrorStatus = 503;
          lastErrorCode = "chaos_injected_failure";
          lastErrorMessage = `Chaos hook skipped provider "${candidate.provider}".`;
          continue;
        }

        const cbKey = buildBreakerKey(
          candidate.provider,
          candidate.model,
          candidate.credentialPool ?? "default",
        );

        const maxAttemptsForCandidate = hasBackup
          ? Math.min(2, maxTotalAttempts - recordedAttempts.length - 1)
          : Math.min(2, maxTotalAttempts - recordedAttempts.length);
        const attemptsBudget = Math.max(1, maxAttemptsForCandidate);

        for (let localTry = 1; localTry <= attemptsBudget; localTry += 1) {
          if (isCallerAborted()) {
            emitTerminalEvent({
              gatewayStatus: "error",
              finishReason: null,
              errorCode: "client_cancelled",
              finalProvider: null,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
            });
            return;
          }

          const remainingMs = deadlineMs - clock.now();
          if (remainingMs <= 0) {
            lastErrorStatus = 504;
            lastErrorCode = "gateway_deadline_exceeded";
            lastErrorMessage = "Gateway request deadline exceeded.";
            break;
          }

          const acquire = await breaker.acquire(cbKey);
          if (!acquire.allowed) {
            const attemptId = `att_${randomUUID()}`;
            await budgetLedger.settleAttempt({
              attemptId,
              reservationId: reservation.id,
              teamId: identity.teamId,
              requestId,
              periodKey: reservation.periodKey,
              provider: candidate.provider,
              model: candidate.model,
              price: candidatePrice,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              billable: false,
              uncertainOrMissingUsage: false,
            });
            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              provider: candidate.provider,
              model: candidate.model,
              statusCode: 503,
              durationMs: 0,
              timeToFirstTokenMs: null,
              outcome: "transient_error",
              errorCode: "circuit_open",
              isFallback: idx > 0,
              synthetic: false,
            });
            lastErrorStatus = 503;
            lastErrorCode = "circuit_open";
            lastErrorMessage = `Circuit breaker open for ${candidate.provider}.`;
            break;
          }

          // Separate first-event deadline leaves room for fallback when primary stalls.
          const attemptFirstEventBudgetMs = Math.max(
            1,
            Math.min(remainingMs, firstEventTimeoutMs),
          );
          const attemptAbort = new AbortController();
          const onCallerAbort = () => attemptAbort.abort(callerAbort.signal.reason);
          callerAbort.signal.addEventListener("abort", onCallerAbort, {
            once: true,
          });
          let firstEventTimer: ReturnType<typeof setTimeout> | null = setTimeout(
            () => {
              attemptAbort.abort(
                new DOMException("First event timeout", "TimeoutError"),
              );
            },
            attemptFirstEventBudgetMs,
          );
          const absoluteTimer = setTimeout(() => {
            attemptAbort.abort(
              new DOMException("Absolute deadline exceeded", "TimeoutError"),
            );
          }, remainingMs);
          let idleTimer: ReturnType<typeof setTimeout> | null = null;

          const clearFirstEventTimer = () => {
            if (firstEventTimer !== null) {
              clearTimeout(firstEventTimer);
              firstEventTimer = null;
            }
          };
          const clearIdleTimer = () => {
            if (idleTimer !== null) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
          };
          const resetIdleTimer = () => {
            clearIdleTimer();
            const left = Math.max(1, Math.min(idleTimeoutMs, deadlineMs - clock.now()));
            idleTimer = setTimeout(() => {
              attemptAbort.abort(
                new DOMException("Stream idle timeout", "TimeoutError"),
              );
            }, left);
          };
          const clearAttemptTimers = () => {
            clearFirstEventTimer();
            clearIdleTimer();
            clearTimeout(absoluteTimer);
            callerAbort.signal.removeEventListener("abort", onCallerAbort);
          };

          const attemptId = `att_${randomUUID()}`;
          const attemptStartMs = clock.now();
          const result = await adapter.chatCompletions(
            { ...outboundBase, model: candidate.model },
            { signal: attemptAbort.signal, requestId },
          );

          if (!result.ok) {
            clearAttemptTimers();
            const durationMs = Math.max(0, clock.now() - attemptStartMs);
            if (isCallerAborted()) {
              emitTerminalEvent({
                gatewayStatus: "error",
                finishReason: null,
                errorCode: "client_cancelled",
                finalProvider: null,
                promptTokens: null,
                completionTokens: null,
                totalTokens: null,
              });
              return;
            }

            if (result.error.outcome !== "client_error") {
              await breaker.recordTransientFailure(cbKey, {
                epoch: acquire.epoch,
                probeLeaseToken: acquire.probeLeaseToken,
              });
            }

            // Confirmed pre-dispatch/HTTP failure -> not billable.
            await budgetLedger.settleAttempt({
              attemptId,
              reservationId: reservation.id,
              teamId: identity.teamId,
              requestId,
              periodKey: reservation.periodKey,
              provider: candidate.provider,
              model: candidate.model,
              price: candidatePrice,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              billable: false,
              uncertainOrMissingUsage: false,
            });

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              provider: candidate.provider,
              model: candidate.model,
              statusCode: result.error.statusCode,
              durationMs,
              timeToFirstTokenMs: null,
              outcome: result.error.outcome,
              errorCode: result.error.errorCode,
              isFallback: idx > 0,
              synthetic: false,
            });
            lastErrorStatus = result.error.statusCode;
            lastErrorCode = result.error.errorCode;
            lastErrorMessage = result.error.message;

            if (result.error.outcome === "client_error") {
              emitTerminalEvent({
                gatewayStatus: "error",
                finishReason: null,
                errorCode: result.error.errorCode,
                finalProvider: candidate.provider,
                promptTokens: null,
                completionTokens: null,
                totalTokens: null,
              });
              return await sendError(
                reply,
                result.error.statusCode,
                requestId,
                result.error.errorCode,
                "invalid_request_error",
                result.error.message,
              );
            }

            if (localTry < attemptsBudget) {
              const retryAfterMs = result.error.retryAfterMs ?? null;
              if (retryAfterMs !== null && retryAfterMs > 0) {
                if (hasBackup || clock.now() + retryAfterMs >= deadlineMs) {
                  break;
                }
              }
              const backoffMs =
                retryAfterMs !== null && retryAfterMs > 0
                  ? retryAfterMs
                  : computeBackoffWithJitterMs({
                      attemptNumber: localTry,
                      random: clock.random(),
                    });
              if (clock.now() + backoffMs < deadlineMs) {
                try {
                  await clock.sleep(backoffMs, callerAbort.signal);
                } catch {
                  emitTerminalEvent({
                    gatewayStatus: "error",
                    finishReason: null,
                    errorCode: "client_cancelled",
                    finalProvider: null,
                    promptTokens: null,
                    completionTokens: null,
                    totalTokens: null,
                  });
                  return;
                }
                continue;
              }
            }
            break;
          }

          if (result.mode === "json") {
            clearAttemptTimers();
            const durationMs = Math.max(0, clock.now() - attemptStartMs);
            ttftTracker.record(candidate.provider, candidate.model, durationMs);
            await breaker.recordSuccess(cbKey, {
              epoch: acquire.epoch,
              probeLeaseToken: acquire.probeLeaseToken,
            });
            const settlement = await budgetLedger.settleAttempt({
              attemptId,
              reservationId: reservation.id,
              teamId: identity.teamId,
              requestId,
              periodKey: reservation.periodKey,
              provider: candidate.provider,
              model: candidate.model,
              price: candidatePrice,
              promptTokens: result.usage.promptTokens,
              completionTokens: result.usage.completionTokens,
              totalTokens: result.usage.totalTokens,
              billable: true,
              uncertainOrMissingUsage:
                result.usage.promptTokens === null ||
                result.usage.completionTokens === null,
            });
            recordSettlement(settlement);

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              provider: candidate.provider,
              model: candidate.model,
              statusCode: result.statusCode,
              durationMs,
              timeToFirstTokenMs: null,
              outcome: "ok",
              errorCode: null,
              isFallback: idx > 0,
              synthetic: false,
            });
            emitTerminalEvent({
              gatewayStatus: "delivered",
              finishReason: result.finishReason,
              errorCode: null,
              finalProvider: candidate.provider,
              promptTokens: result.usage.promptTokens,
              completionTokens: result.usage.completionTokens,
              totalTokens: result.usage.totalTokens,
            });
            return await reply
              .code(200)
              .header("x-request-id", requestId)
              .send(result.body);
          }

          // Streaming: wait for FIRST valid forwardable SSE event (heartbeats do NOT clear firstEventTimer!).
          const parser = new IncrementalSseParser();
          const accumulator = new StreamAccumulator(result.startedAtMs);
          const reader = result.responseStream.getReader();
          const preCommitEvents: ParsedSseEvent[] = [];
          let committed = false;
          const preCommit = {
            failed: false,
            errorCode: "stream_empty_before_commit",
          };

          try {
            let chunk = await reader.read();
            while (!chunk.done) {
              const events = parser.push(chunk.value);
              for (const ev of events) {
                accumulator.recordEvent(ev, performance.now());
                preCommitEvents.push(ev);
                if (isForwardableSseEvent(ev)) {
                  committed = true;
                }
              }
              if (committed) break;
              chunk = await reader.read();
            }

            if (!committed) {
              const trailing = parser.flush();
              for (const ev of trailing) {
                accumulator.recordEvent(ev, performance.now());
                preCommitEvents.push(ev);
                if (isForwardableSseEvent(ev)) committed = true;
              }
            }

            if (!committed) {
              preCommit.failed = true;
            }
          } catch {
            preCommit.failed = true;
            preCommit.errorCode = attemptAbort.signal.aborted
              ? "stream_first_event_timeout"
              : "stream_error_before_commit";
          }

          if (preCommit.failed) {
            clearAttemptTimers();
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel errors.
            }
            if (isCallerAborted()) {
              emitTerminalEvent({
                gatewayStatus: "error",
                finishReason: null,
                errorCode: "client_cancelled",
                finalProvider: null,
                promptTokens: null,
                completionTokens: null,
                totalTokens: null,
              });
              return;
            }
            await breaker.recordTransientFailure(cbKey, {
              epoch: acquire.epoch,
              probeLeaseToken: acquire.probeLeaseToken,
            });
            // Pre-commit stream failure -> mark pending if stalled/uncertain, not_billable if clean EOF empty.
            const uncertain = preCommit.errorCode === "stream_first_event_timeout";
            const settlement = await budgetLedger.settleAttempt({
              attemptId,
              reservationId: reservation.id,
              teamId: identity.teamId,
              requestId,
              periodKey: reservation.periodKey,
              provider: candidate.provider,
              model: candidate.model,
              price: candidatePrice,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              billable: uncertain,
              uncertainOrMissingUsage: uncertain,
            });
            recordSettlement(settlement);

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              provider: candidate.provider,
              model: candidate.model,
              statusCode: 502,
              durationMs: Math.max(0, clock.now() - attemptStartMs),
              timeToFirstTokenMs: null,
              outcome: "transient_error",
              errorCode: preCommit.errorCode,
              isFallback: idx > 0,
              synthetic: false,
            });
            lastErrorStatus = 502;
            lastErrorCode = preCommit.errorCode;
            lastErrorMessage = `Upstream stream (${candidate.provider}) failed before emitting content.`;
            // If first-event timed out and we have a backup, move straight to backup to preserve latency budget!
            if (uncertain && hasBackup) {
              break;
            }
            continue;
          }

          // First valid chunk arrived! Switch from first-event timer to post-commit idle timer.
          clearFirstEventTimer();
          resetIdleTimer();

          reply.hijack();
          reply.raw.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
            "x-request-id": requestId,
          });
          reply.raw.flushHeaders();

          const writeChunk = async (text: string): Promise<void> => {
            if (reply.raw.destroyed || reply.raw.writableEnded) {
              throw new Error("downstream_closed");
            }
            const ok = reply.raw.write(text);
            if (!ok) {
              await new Promise<void>((resolve, reject) => {
                const onDrain = () => {
                  reply.raw.off("close", onClosed);
                  resolve();
                };
                const onClosed = () => {
                  reply.raw.off("drain", onDrain);
                  reject(new Error("downstream_closed"));
                };
                reply.raw.once("drain", onDrain);
                reply.raw.once("close", onClosed);
              });
            }
          };

          const streamState = {
            interrupted: false,
            errorCode: null as string | null,
            emittedDone: false,
            sawDone: preCommitEvents.some((e) => e.isDone),
          };

          try {
            for (const ev of preCommitEvents) {
              if (ev.isDone) {
                if (!streamState.emittedDone) {
                  streamState.emittedDone = true;
                  await writeChunk("data: [DONE]\n\n");
                }
              } else {
                await writeChunk(`data: ${ev.data}\n\n`);
              }
            }

            if (!streamState.sawDone) {
              let next = await reader.read();
              while (!next.done) {
                resetIdleTimer();
                const events = parser.push(next.value);
                for (const ev of events) {
                  accumulator.recordEvent(ev, performance.now());
                  if (ev.isDone) {
                    streamState.sawDone = true;
                    if (!streamState.emittedDone) {
                      streamState.emittedDone = true;
                      await writeChunk("data: [DONE]\n\n");
                    }
                  } else {
                    await writeChunk(`data: ${ev.data}\n\n`);
                  }
                }
                next = await reader.read();
              }

              const trailing = parser.flush();
              for (const ev of trailing) {
                accumulator.recordEvent(ev, performance.now());
                if (ev.isDone) {
                  streamState.sawDone = true;
                  if (!streamState.emittedDone) {
                    streamState.emittedDone = true;
                    await writeChunk("data: [DONE]\n\n");
                  }
                } else {
                  await writeChunk(`data: ${ev.data}\n\n`);
                }
              }
            }

            const summary = accumulator.getSummary();
            if (!streamState.emittedDone && summary.finishReason !== null) {
              streamState.emittedDone = true;
              await writeChunk("data: [DONE]\n\n");
            } else if (!streamState.emittedDone) {
              streamState.interrupted = true;
              streamState.errorCode = "stream_truncated";
            }
          } catch {
            streamState.interrupted = true;
            streamState.errorCode = isCallerAborted()
              ? "stream_client_cancelled"
              : attemptAbort.signal.aborted
                ? "stream_idle_timeout"
                : "stream_interrupted";
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel errors.
            }
          } finally {
            clearAttemptTimers();
            if (!reply.raw.writableEnded && !reply.raw.destroyed) {
              reply.raw.end();
            }

            const summary = accumulator.getSummary();
            if (summary.timeToFirstTokenMs !== null && !streamState.interrupted) {
              ttftTracker.record(
                candidate.provider,
                candidate.model,
                summary.timeToFirstTokenMs,
              );
            }
            if (streamState.interrupted && !isCallerAborted()) {
              await breaker.recordTransientFailure(cbKey, {
                epoch: acquire.epoch,
                probeLeaseToken: acquire.probeLeaseToken,
              });
            } else if (!streamState.interrupted) {
              await breaker.recordSuccess(cbKey, {
                epoch: acquire.epoch,
                probeLeaseToken: acquire.probeLeaseToken,
              });
            }

            const settlement = await budgetLedger.settleAttempt({
              attemptId,
              reservationId: reservation.id,
              teamId: identity.teamId,
              requestId,
              periodKey: reservation.periodKey,
              provider: candidate.provider,
              model: candidate.model,
              price: candidatePrice,
              promptTokens: summary.usage.promptTokens,
              completionTokens: summary.usage.completionTokens,
              totalTokens: summary.usage.totalTokens,
              billable: true,
              uncertainOrMissingUsage:
                streamState.interrupted ||
                summary.usage.promptTokens === null ||
                summary.usage.completionTokens === null,
            });
            recordSettlement(settlement);

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              provider: candidate.provider,
              model: candidate.model,
              statusCode: result.statusCode,
              durationMs: Math.max(0, clock.now() - attemptStartMs),
              timeToFirstTokenMs: summary.timeToFirstTokenMs,
              outcome: streamState.interrupted ? "interrupted" : "ok",
              errorCode: streamState.errorCode,
              isFallback: idx > 0,
              synthetic: false,
            });

            emitTerminalEvent({
              gatewayStatus: streamState.interrupted ? "interrupted" : "delivered",
              finishReason: summary.finishReason,
              errorCode: streamState.errorCode,
              finalProvider: candidate.provider,
              promptTokens: summary.usage.promptTokens,
              completionTokens: summary.usage.completionTokens,
              totalTokens: summary.usage.totalTokens,
            });
          }
          return;
        }
      }

      emitTerminalEvent({
        gatewayStatus: "error",
        finishReason: null,
        errorCode: lastErrorCode,
        finalProvider: null,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
      });
      return await sendError(
        reply,
        lastErrorStatus,
        requestId,
        lastErrorCode,
        "upstream_error",
        lastErrorMessage,
      );
    } finally {
      cleanupClientListeners();
      // Always release confirmed unused reservation (retains hold automatically if any attempt is pending).
      await budgetLedger.finalizeReservation(reservation.id).catch(() => {
        // Alerting hook will observe stale open holds during reconciliation.
      });
    }
  });

  return app;
}
