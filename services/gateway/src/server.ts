import { createHash, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import {
  detectLocale,
  evaluateCacheEligibility,
  normalizeProviderId,
  type ApiErrorEnvelope,
  type AttemptKind,
  type CostStatus,
  type FinalValidationStatus,
  type PolicyDecision,
  type ProviderId,
  type RouteDeploymentConfig,
  type SchemaValidationStatus,
  type SemanticCachePartitionKey,
  type TraceEventAttempt,
  type TraceEventV2,
} from "@veyra/contracts";
import type { SemanticCacheStore } from "@veyra/db";
import type { EmbeddingClient } from "./embedder.js";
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
import { checkBlockedTopics } from "./policy.js";
import { createMemoryRateLimiter, type RateLimiter } from "./rateLimiter.js";
import {
  redactPayload,
  sanitizeDiagnostic,
  UnsupportedContentError,
} from "./redact.js";
import {
  planRoute,
  type RouteCandidate,
  type RoutingPolicy,
} from "./routePlanner.js";
import {
  BoundedSchemaRegistry,
  extractChoiceContent,
  parseResponseFormat,
  validateJsonOutput,
  type CompiledSchemaValidator,
} from "./schemaGuard.js";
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
  /** Shared absolute request deadline including backoff and repair. Default 30,000 ms. */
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
        | "qualitySource"
        | "credentialPool"
      >
    >
  >;
  /** Optional semantic cache store + local embedding client (default OFF unless enabled per route). */
  semanticCacheStore?: SemanticCacheStore;
  embeddingClient?: EmbeddingClient;
  /** Routes explicitly approved for read-only FAQ semantic caching (default: ["faq"]). */
  approvedFaqRoutes?: readonly string[];
  /**
   * Optional verifier checking trusted prompt metadata headers against the team's
   * immutable prompt snapshot (required in production for prompt_agent/eval_runner keys).
   */
  resolvePromptSnapshot?: (
    teamId: string,
    promptName: string,
    version: number,
  ) => Promise<{ contentDigest: string } | null>;
  /**
   * Optional dynamic route snapshot loader keyed strictly by (authenticated teamId, routeKey).
   * Enables zero-restart policy publishing and per-request revision pinning across retries/repair.
   */
  routeSnapshotProvider?: (
    teamId: string,
    routeKey: string,
  ) => Promise<{
    routeKey: string;
    version: number;
    policy: RoutingPolicy;
    defaultProvider: ProviderId;
    defaultModel: string;
    deployments: readonly RouteDeploymentConfig[];
    blockedTopics?: readonly string[];
  } | null>;
}

const chatRequestSchema = z.looseObject({
  model: z.string().min(1).max(200),
  messages: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
  stream: z.boolean().optional(),
  tools: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
  tool_choice: z.unknown().optional(),
  response_format: z.unknown().optional(),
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
      message: sanitizeDiagnostic(message, 280),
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

function buildValidatedSsePayload(params: {
  requestId: string;
  model: string;
  content: string;
  finishReason: string;
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
  };
}): string {
  const created = Math.floor(Date.now() / 1000);
  const chunkId = `chatcmpl_${params.requestId.replace(/^req_/, "")}`;
  const firstChunk = {
    id: chunkId,
    object: "chat.completion.chunk",
    created,
    model: params.model,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: params.content },
        finish_reason: null,
      },
    ],
  };
  const finalChunk: Record<string, unknown> = {
    id: chunkId,
    object: "chat.completion.chunk",
    created,
    model: params.model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: params.finishReason,
      },
    ],
  };
  if (params.usage.promptTokens !== null && params.usage.completionTokens !== null) {
    finalChunk.usage = {
      prompt_tokens: params.usage.promptTokens,
      completion_tokens: params.usage.completionTokens,
      total_tokens:
        params.usage.totalTokens ??
        params.usage.promptTokens + params.usage.completionTokens,
    };
  }
  return `data: ${JSON.stringify(firstChunk)}\n\ndata: ${JSON.stringify(finalChunk)}\n\ndata: [DONE]\n\n`;
}

function extractStreamContentAndRefusal(events: readonly ParsedSseEvent[]): {
  content: string;
  refused: boolean;
} {
  let content = "";
  let refused = false;
  for (const ev of events) {
    if (ev.isDone) continue;
    try {
      const parsed = JSON.parse(ev.data) as Record<string, unknown>;
      const choices: unknown[] = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first: unknown = choices[0];
      if (typeof first !== "object" || first === null || Array.isArray(first)) {
        continue;
      }
      const choice = first as Record<string, unknown>;
      if (choice.finish_reason === "content_filter") {
        refused = true;
      }
      const delta = choice.delta;
      if (typeof delta === "object" && delta !== null && !Array.isArray(delta)) {
        const d = delta as Record<string, unknown>;
        if (typeof d.content === "string") {
          content += d.content;
        }
        if (typeof d.refusal === "string" && d.refusal.length > 0) {
          refused = true;
        }
      }
    } catch {
      // Ignore malformed chunk JSON during content aggregation.
    }
  }
  return { content, refused };
}

function addRedactionCounts(
  target: TraceEventV2["redactionCounts"],
  addition: TraceEventV2["redactionCounts"],
): void {
  for (const [k, v] of Object.entries(addition)) {
    if (typeof v !== "number" || v <= 0) continue;
    const key = k as keyof TraceEventV2["redactionCounts"];
    target[key] = (target[key] ?? 0) + v;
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
  const schemaRegistry = new BoundedSchemaRegistry();
  const configuredProviders = new Set<ProviderId>(
    Object.keys(deps.adapters) as ProviderId[],
  );

  // Allowlisted metadata-only logging; never log headers, authorization, bodies or invalid model output.
  const app = Fastify({
    bodyLimit: maxBodyBytes,
    logger: false,
  });

  app.setErrorHandler((err, _request, reply) => {
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const safeStatus = statusCode >= 400 && statusCode < 600 ? statusCode : 500;
    const rawCode =
      typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : "gateway_error";
    const safeMessage =
      safeStatus === 413
        ? "Request body exceeds allowed size limit."
        : safeStatus === 400
          ? "Request body could not be parsed."
          : "Internal gateway error.";
    return reply.code(safeStatus).send({
      error: {
        message: safeMessage,
        type: safeStatus >= 500 ? "server_error" : "invalid_request_error",
        code: sanitizeDiagnostic(rawCode, 64),
      },
    });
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

    // Optional team-scoped named route selection via X-Tomato-Route header.
    const rawRouteHeader = request.headers["x-tomato-route"];
    const routeHeaderStr = Array.isArray(rawRouteHeader)
      ? rawRouteHeader[0]
      : rawRouteHeader;
    const routeHeaderTrimmed = routeHeaderStr?.trim() ?? "";
    const explicitRouteRequested = routeHeaderTrimmed.length > 0;
    const requestedRouteKey = explicitRouteRequested
      ? routeHeaderTrimmed.toLowerCase()
      : "default";
    if (explicitRouteRequested && !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(requestedRouteKey)) {
      return sendError(
        reply,
        400,
        requestId,
        "invalid_route_key",
        "invalid_request_error",
        "X-Tomato-Route header must contain 1–48 lowercase letters, digits, hyphens, or underscores.",
      );
    }

    // Fetch and PIN one immutable route snapshot for this entire request (including retries/repair).
    if (explicitRouteRequested && !deps.routeSnapshotProvider) {
      return sendError(
        reply,
        503,
        requestId,
        "route_resolution_unavailable",
        "server_error",
        "Named route resolution is not configured on this gateway.",
      );
    }
    let pinnedSnapshot: Awaited<ReturnType<NonNullable<GatewayDeps["routeSnapshotProvider"]>>> = null;
    if (deps.routeSnapshotProvider) {
      try {
        pinnedSnapshot = await deps.routeSnapshotProvider(identity.teamId, requestedRouteKey);
      } catch {
        return sendError(
          reply,
          503,
          requestId,
          "route_resolution_unavailable",
          "server_error",
          "Route snapshot storage is unavailable; request rejected safely.",
        );
      }
    }
    if (explicitRouteRequested && !pinnedSnapshot) {
      // Return 404 without disclosing whether the route exists on any other team.
      return sendError(
        reply,
        404,
        requestId,
        "route_not_found",
        "not_found_error",
        "Requested route was not found for this team.",
      );
    }
    const pinnedRouteKey = pinnedSnapshot?.routeKey ?? requestedRouteKey;
    const pinnedRouteVersion = pinnedSnapshot?.version ?? null;
    const effectiveBlockedTopics =
      pinnedSnapshot?.blockedTopics ?? identity.blockedTopics;
    if (pinnedRouteVersion !== null) {
      reply.header("x-veyra-route-key", pinnedRouteKey);
      reply.header("x-veyra-route-version", String(pinnedRouteVersion));
    }

    // Trusted internal headers: restricted strictly to scoped internal identities.
    const rawEvalPin = request.headers["x-veyra-eval-pin-model"];
    const evalPinHeader = Array.isArray(rawEvalPin) ? rawEvalPin[0] : rawEvalPin;
    const requestedEvalPin = evalPinHeader !== undefined && evalPinHeader.trim() !== "";
    const evalPinModel = evalPinHeader === "true";

    const rawPromptName = request.headers["x-veyra-prompt-name"];
    const promptNameHeader = Array.isArray(rawPromptName) ? rawPromptName[0] : rawPromptName;
    const rawPromptVer = request.headers["x-veyra-prompt-version"];
    const promptVerStr = Array.isArray(rawPromptVer) ? rawPromptVer[0] : rawPromptVer;
    const rawPromptDigest = request.headers["x-veyra-prompt-digest"];
    const promptDigestStr = Array.isArray(rawPromptDigest) ? rawPromptDigest[0] : rawPromptDigest;
    const hasPromptHeaders = Boolean(
      promptNameHeader?.trim() || promptVerStr?.trim() || promptDigestStr?.trim(),
    );

    const scopes = identity.keyScopes ?? [];
    const canEvalPin = scopes.includes("eval_runner");
    const canSetPromptMeta =
      scopes.includes("prompt_agent") || scopes.includes("eval_runner");

    if (requestedEvalPin && !canEvalPin) {
      return sendError(
        reply,
        403,
        requestId,
        "eval_pin_forbidden",
        "permission_error",
        "X-Veyra-Eval-Pin-Model is restricted to scoped eval_runner identities.",
      );
    }

    if (hasPromptHeaders && !canSetPromptMeta) {
      return sendError(
        reply,
        403,
        requestId,
        "prompt_metadata_forbidden",
        "permission_error",
        "Trusted prompt metadata headers are restricted to internal agent and eval_runner identities.",
      );
    }

    let trustedPromptName: string | null =
      hasPromptHeaders &&
      promptNameHeader &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(promptNameHeader.trim())
        ? promptNameHeader.trim()
        : null;
    let trustedPromptVersion: number | null =
      hasPromptHeaders && promptVerStr && /^\d+$/.test(promptVerStr.trim())
        ? Number(promptVerStr.trim())
        : null;
    let trustedPromptDigest: string | null =
      hasPromptHeaders &&
      promptDigestStr &&
      /^[a-f0-9]{8,64}$/i.test(promptDigestStr.trim())
        ? promptDigestStr.trim().toLowerCase()
        : null;

    if (hasPromptHeaders) {
      if (!deps.resolvePromptSnapshot) {
        return sendError(
          reply,
          403,
          requestId,
          "prompt_metadata_unverifiable",
          "permission_error",
          "Prompt metadata verifier is not configured; private metadata rejected.",
        );
      }
      if (!trustedPromptName || trustedPromptVersion === null || !trustedPromptDigest) {
        return sendError(
          reply,
          400,
          requestId,
          "invalid_prompt_metadata",
          "invalid_request_error",
          "Prompt metadata requires valid name, integer version, and SHA digest.",
        );
      }
      const verified = await deps.resolvePromptSnapshot(
        identity.teamId,
        trustedPromptName,
        trustedPromptVersion,
      );
      if (!verified || verified.contentDigest.toLowerCase() !== trustedPromptDigest) {
        trustedPromptName = null;
        trustedPromptVersion = null;
        trustedPromptDigest = null;
        return sendError(
          reply,
          403,
          requestId,
          "prompt_metadata_mismatch",
          "permission_error",
          "Prompt metadata does not match an immutable snapshot for this team.",
        );
      }
    }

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
        policyDecision: "allowed",
        policyCode: "allowed",
        schemaValidationStatus: "not_requested",
        repairAttempted: false,
        repairCostMicroInr: null,
        repairDurationMs: null,
        finalValidationStatus: "not_requested",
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
          policyDecision: "allowed",
          policyCode: "allowed",
          schemaValidationStatus: "not_requested",
          repairAttempted: false,
          repairCostMicroInr: null,
          repairDurationMs: null,
          finalValidationStatus: "not_requested",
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
          policyDecision: "allowed",
          policyCode: "allowed",
          schemaValidationStatus: "not_requested",
          repairAttempted: false,
          repairCostMicroInr: null,
          repairDurationMs: null,
          finalValidationStatus: "not_requested",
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

    // 2. Redact nested PII (messages, tool arguments, tool results, schema annotations) before any policy/provider step.
    let redactedRequest: ChatCompletionRequest;
    const redactionCounts: TraceEventV2["redactionCounts"] = {};
    let totalRedacted = 0;

    try {
      const redaction = redactPayload(bodyData);
      redactedRequest = redaction.redacted as ChatCompletionRequest;
      addRedactionCounts(redactionCounts, redaction.counts);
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
        policyDecision: "allowed",
        policyCode: "allowed",
        schemaValidationStatus: "not_requested",
        repairAttempted: false,
        repairCostMicroInr: null,
        repairDurationMs: null,
        finalValidationStatus: "not_requested",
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

    // 3. Enforce authenticated team's literal blocked_topics BEFORE cache lookup, routing, or paid reservations.
    // Check raw payload (so PII placeholders do not obscure a phrase) AND redacted payload; never echo matched text.
    const topicCheckRaw = checkBlockedTopics(bodyData, effectiveBlockedTopics);
    const topicCheckRedacted = topicCheckRaw.allowed
      ? checkBlockedTopics(redactedRequest, effectiveBlockedTopics)
      : topicCheckRaw;
    if (!topicCheckRedacted.allowed) {
      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        routeKey: pinnedRouteKey,
        routeVersion: pinnedRouteVersion,
        environment: envName,
        requestedModel,
        routingPolicy: "policy_blocked",
        routingReason: "Request denied by team blocked-topic policy before dispatch.",
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: "error",
        finishReason: null,
        errorCode: "blocked_topic_policy",
        streamed: wantsStream,
        usedFallback: false,
        finalProvider: null,
        cacheDecision: "bypassed_disabled",
        cacheEligible: false,
        redactionCounts,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: 0,
        usagePending: false,
        costStatus: "confirmed_zero",
        limitResetAtIso: null,
        policyDecision: "blocked_topic",
        policyCode: "blocked_topic_policy",
        schemaValidationStatus: "not_requested",
        repairAttempted: false,
        repairCostMicroInr: null,
        repairDurationMs: null,
        finalValidationStatus: "not_requested",
        attempts: [],
      });
      return sendError(
        reply,
        403,
        requestId,
        "blocked_topic_policy",
        "policy_error",
        "Request was rejected by the team's blocked-topic policy.",
      );
    }

    // 4. Parse and compile response_format (json_schema validated strictly via bounded Ajv).
    const parsedFormat = parseResponseFormat(redactedRequest.response_format, hasTools);
    if (parsedFormat.kind === "invalid") {
      deps.traceBuffer.tryOffer({
        schemaVersion: 2,
        eventId: `evt_${randomUUID()}`,
        requestId,
        teamId: identity.teamId,
        teamSlug: identity.teamSlug,
        route: "/v1/chat/completions",
        environment: envName,
        requestedModel,
        routingPolicy: "schema_rejected",
        routingReason: "Rejected invalid or unsafe JSON schema before dispatch.",
        startedAtIso,
        finishedAtIso: new Date(clock.now()).toISOString(),
        totalDurationMs: Math.max(0, clock.now() - startClockMs),
        gatewayStatus: "error",
        finishReason: null,
        errorCode: parsedFormat.code,
        streamed: wantsStream,
        usedFallback: false,
        finalProvider: null,
        cacheDecision: "bypassed_disabled",
        cacheEligible: false,
        redactionCounts,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: 0,
        usagePending: false,
        costStatus: "confirmed_zero",
        limitResetAtIso: null,
        policyDecision: "allowed",
        policyCode: "allowed",
        schemaValidationStatus: "skipped_error",
        repairAttempted: false,
        repairCostMicroInr: null,
        repairDurationMs: null,
        finalValidationStatus: "skipped",
        attempts: [],
      });
      return sendError(
        reply,
        400,
        requestId,
        parsedFormat.code,
        "invalid_request_error",
        parsedFormat.message,
      );
    }

    let compiledValidator: CompiledSchemaValidator | null = null;
    if (parsedFormat.kind === "json_schema") {
      const compiled = schemaRegistry.compile(
        parsedFormat.spec,
        parsedFormat.cacheKey,
      );
      if (!compiled.ok) {
        deps.traceBuffer.tryOffer({
          schemaVersion: 2,
          eventId: `evt_${randomUUID()}`,
          requestId,
          teamId: identity.teamId,
          teamSlug: identity.teamSlug,
          route: "/v1/chat/completions",
          environment: envName,
          requestedModel,
          routingPolicy: "schema_rejected",
          routingReason: "JSON schema failed strict Ajv compilation.",
          startedAtIso,
          finishedAtIso: new Date(clock.now()).toISOString(),
          totalDurationMs: Math.max(0, clock.now() - startClockMs),
          gatewayStatus: "error",
          finishReason: null,
          errorCode: compiled.code,
          streamed: wantsStream,
          usedFallback: false,
          finalProvider: null,
          cacheDecision: "bypassed_disabled",
          cacheEligible: false,
          redactionCounts,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          costMicroInr: 0,
          usagePending: false,
          costStatus: "confirmed_zero",
          limitResetAtIso: null,
          policyDecision: "allowed",
          policyCode: "allowed",
          schemaValidationStatus: "skipped_error",
          repairAttempted: false,
          repairCostMicroInr: null,
          repairDurationMs: null,
          finalValidationStatus: "skipped",
          attempts: [],
        });
        return sendError(
          reply,
          400,
          requestId,
          compiled.code,
          "invalid_request_error",
          compiled.message,
        );
      }
      compiledValidator = compiled.validator;
    }

    let cacheDecision: TraceEventV2["cacheDecision"] = "bypassed_disabled";
    let cacheEligible = false;
    let cacheSimilarity: number | null = null;
    let cacheThreshold: number | null = null;
    let cacheAgeMs: number | null = null;
    let cacheExpiresAtIso: string | null = null;
    let cacheReason: string | null = null;
    let cacheSourceRevision: string | null = null;

    let pendingCacheWrite: {
      partition: SemanticCachePartitionKey;
      question: string;
      embedding: readonly number[];
      ttlSeconds: number;
      configRevision: number;
      sourceRevision: string;
    } | null = null;

    const approvedFaqSet = new Set(
      (deps.approvedFaqRoutes ?? ["faq"]).map((r) => r.trim().toLowerCase()),
    );
    const typedMsgs: Array<{ role?: unknown; content?: unknown }> = Array.isArray(
      redactedRequest.messages,
    )
      ? redactedRequest.messages.filter(
          (m): m is { role?: unknown; content?: unknown } =>
            typeof m === "object" && m !== null && !Array.isArray(m),
        )
      : [];
    const userMsgs = typedMsgs.filter((m) => m.role === "user");
    const singleUserText =
      userMsgs.length === 1 && typeof userMsgs[0]?.content === "string"
        ? userMsgs[0].content
        : "";
    const chaosActive = parseChaosFailProvider(request.headers["x-tomato-chaos"], evalEnabled) !== null;

    const hasUnsupportedRole = typedMsgs.some(
      (m) => m.role !== "user" && m.role !== "system",
    );
    const hasCustomSystemPrompt = typedMsgs.some(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.trim().length > 0 && !trustedPromptName,
    );

    if (deps.semanticCacheStore) {
      let cacheCfg = null;
      try {
        cacheCfg = await deps.semanticCacheStore.getConfig(
          identity.teamId,
          envName,
          pinnedRouteKey,
        );
      } catch {
        cacheDecision = "cache_unavailable";
        cacheReason = "Semantic cache configuration store unavailable; bypassed safely.";
      }

      if (cacheCfg !== null && cacheDecision !== "cache_unavailable") {
        const elig = evaluateCacheEligibility({
          config: cacheCfg,
          routeKey: pinnedRouteKey,
          userMessage: singleUserText,
          totalMessages: redactedRequest.messages.length,
          userMessageCount: userMsgs.length,
          hasTools,
          hasJsonSchema: parsedFormat.kind === "json_schema",
          hasJsonObject: parsedFormat.kind === "json_object",
          hasUnsupportedRole,
          hasCustomSystemPrompt,
          hasRedactions: totalRedacted > 0,
          evalPinModel,
          chaosActive,
          temperature: bodyData.temperature,
          isApprovedFaqRoute: approvedFaqSet.has(pinnedRouteKey),
        });
        cacheDecision = elig.cacheDecision;
        cacheEligible = elig.eligible;
        cacheReason = elig.reason;
        cacheThreshold = elig.eligible ? cacheCfg.similarityThreshold : null;

        if (elig.eligible) {
          if (!deps.embeddingClient) {
            cacheDecision = "cache_unavailable";
            cacheEligible = false;
            cacheReason = "Local embedding service is not configured; bypassed safely.";
          } else {
            try {
              const emb = await deps.embeddingClient.embed(singleUserText);
              const systemContextText = typedMsgs
                .filter((m) => m.role === "system")
                .map((m) => (typeof m.content === "string" ? m.content : ""))
                .join("\n");
              const digestHex = (s: string) =>
                createHash("sha256").update(s).digest("hex").slice(0, 16);
              const partition: SemanticCachePartitionKey = {
                teamId: identity.teamId,
                environment: envName,
                routeKey: pinnedRouteKey,
                routeVersion: pinnedRouteVersion ?? 0,
                promptName: trustedPromptName ?? "",
                promptVersion: trustedPromptVersion ?? 0,
                promptDigest: trustedPromptDigest ?? "",
                knowledgeRevision: cacheCfg.knowledgeRevision,
                embeddingModelRevision: emb.modelRevision,
                locale: detectLocale(singleUserText),
                modelKey: requestedModel,
                generationParamsDigest: digestHex(
                  JSON.stringify({
                    temperature: bodyData.temperature ?? "unset",
                    max_tokens: bodyData.max_tokens ?? defaultMaxCompletionTokens,
                  }),
                ),
                effectiveContextDigest: digestHex(systemContextText),
              };
              const sourceRevision = `route:${pinnedRouteKey}@v${pinnedRouteVersion ?? 0}|kb:${cacheCfg.knowledgeRevision}|prm:${trustedPromptName ?? "none"}@v${trustedPromptVersion ?? 0}`;
              const lookup = await deps.semanticCacheStore.lookup({
                partition,
                question: singleUserText,
                embedding: emb.vector,
                threshold: cacheCfg.similarityThreshold,
                nowMs: clock.now(),
              });
              cacheSimilarity = lookup.similarity;
              cacheThreshold = lookup.threshold;
              cacheAgeMs = lookup.ageMs;
              cacheReason = lookup.reason;
              cacheSourceRevision = lookup.entry?.approvedSourceRevision ?? sourceRevision;

              if (lookup.outcome === "hit" && lookup.entry) {
                cacheDecision = "hit";
                cacheExpiresAtIso = new Date(lookup.entry.expiresAtMs).toISOString();
                const responseId = `chatcmpl_cache_${randomUUID().slice(0, 12)}`;
                deps.traceBuffer.tryOffer({
                  schemaVersion: 2,
                  eventId: `evt_${randomUUID()}`,
                  requestId,
                  teamId: identity.teamId,
                  teamSlug: identity.teamSlug,
                  route: "/v1/chat/completions",
                  routeKey: pinnedRouteKey,
                  routeVersion: pinnedRouteVersion,
                  promptName: trustedPromptName,
                  promptVersion: trustedPromptVersion,
                  promptDigest: trustedPromptDigest,
                  environment: envName,
                  requestedModel,
                  routingPolicy: "semantic_cache_hit",
                  routingReason: lookup.reason,
                  startedAtIso,
                  finishedAtIso: new Date(clock.now()).toISOString(),
                  totalDurationMs: Math.max(0, clock.now() - startClockMs),
                  gatewayStatus: "delivered",
                  finishReason: "stop",
                  errorCode: null,
                  streamed: wantsStream,
                  usedFallback: false,
                  finalProvider: null,
                  cacheDecision: "hit",
                  cacheEligible: true,
                  cacheSimilarity,
                  cacheThreshold,
                  cacheAgeMs,
                  cacheExpiresAtIso,
                  cacheReason,
                  cacheSourceRevision,
                  redactionCounts,
                  promptTokens: null,
                  completionTokens: null,
                  totalTokens: null,
                  costMicroInr: 0,
                  usagePending: false,
                  costStatus: "confirmed_zero",
                  limitResetAtIso: null,
                  policyDecision: "allowed",
                  policyCode: "allowed",
                  schemaValidationStatus: "not_requested",
                  repairAttempted: false,
                  repairCostMicroInr: null,
                  repairDurationMs: null,
                  finalValidationStatus: "not_requested",
                  attempts: [],
                });

                reply.header("x-veyra-cache", "hit");
                if (cacheSimilarity !== null) {
                  reply.header("x-veyra-cache-similarity", String(cacheSimilarity));
                }
                if (wantsStream) {
                  const ssePayload = buildValidatedSsePayload({
                    requestId: responseId,
                    model: lookup.entry.responseModel,
                    content: lookup.entry.approvedAnswer,
                    finishReason: "stop",
                    usage: {
                      promptTokens: null,
                      completionTokens: null,
                      totalTokens: null,
                    },
                  });
                  return await reply
                    .code(200)
                    .header("x-request-id", requestId)
                    .header("content-type", "text/event-stream; charset=utf-8")
                    .header("cache-control", "no-cache")
                    .send(ssePayload);
                }
                return await reply
                  .code(200)
                  .header("x-request-id", requestId)
                  .send({
                    id: responseId,
                    object: "chat.completion",
                    created: Math.floor(clock.now() / 1000),
                    model: lookup.entry.responseModel,
                    choices: [
                      {
                        index: 0,
                        message: { role: "assistant", content: lookup.entry.approvedAnswer },
                        finish_reason: "stop",
                      },
                    ],
                  });
              }
              cacheDecision = "miss";
              pendingCacheWrite = {
                partition,
                question: singleUserText,
                embedding: emb.vector,
                ttlSeconds: cacheCfg.ttlSeconds,
                configRevision: cacheCfg.revision,
                sourceRevision,
              };
            } catch {
              cacheDecision = "cache_unavailable";
              cacheEligible = false;
              cacheReason = "Semantic cache or embedder failed; bypassed to live provider.";
            }
          }
        }
      }
    } else if (hasTools) {
      cacheDecision = "bypassed_tool_call";
    } else if (totalRedacted > 0) {
      cacheDecision = "bypassed_pii";
    }

    // 5. Build candidate list from authenticated team's route snapshot + prices + measured TTFT.
    const rawCandidates: RouteCandidate[] = [];
    const pricesByCandidate = new Map<string, PriceRevision | null>();
    const seen = new Set<string>();

    const pushCandidate = async (
      provider: ProviderId,
      model: string,
      opts?: { enabled?: boolean; capabilities?: RouteDeploymentConfig["capabilities"] },
    ) => {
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

      const ttftStats = ttftTracker.getStats(provider, model);
      const ttftForRanking = ttftStats?.medianMs ?? meta?.recentHealthyTtftMs;
      const costForRanking =
        price !== null
          ? price.promptMicroInrPer1k + price.completionMicroInrPer1k
          : meta?.configuredCostMicroInrPer1k;

      const mergedCaps = opts?.capabilities ?? meta?.capabilities;
      const candidate: RouteCandidate = {
        provider,
        model,
        priority: rawCandidates.length,
        ...(opts?.enabled !== undefined ? { enabled: opts.enabled } : {}),
        ...(mergedCaps ? { capabilities: mergedCaps } : {}),
        ...(meta?.credentialPool ? { credentialPool: meta.credentialPool } : {}),
        ...(price !== null
          ? {
              promptMicroInrPer1k: price.promptMicroInrPer1k,
              completionMicroInrPer1k: price.completionMicroInrPer1k,
              priceRevisionId: price.id,
              fxRevision: price.fxRevision,
            }
          : {}),
        ...(typeof costForRanking === "number"
          ? { configuredCostMicroInrPer1k: costForRanking }
          : {}),
        ...(typeof ttftForRanking === "number"
          ? {
              recentHealthyTtftMs: ttftForRanking,
              ...(ttftStats
                ? {
                    ttftSampleSize: ttftStats.sampleSize,
                    ttftLastUpdatedMs: ttftStats.lastUpdatedMs,
                  }
                : {}),
            }
          : {}),
        ...(typeof meta?.approvedQualityScore === "number"
          ? {
              approvedQualityScore: meta.approvedQualityScore,
              ...(meta.qualitySource ? { qualitySource: meta.qualitySource } : {}),
            }
          : {}),
      };
      rawCandidates.push(candidate);
    };

    if (pinnedSnapshot && pinnedSnapshot.deployments.length > 0) {
      const sorted = [...pinnedSnapshot.deployments].sort(
        (a, b) => a.priority - b.priority,
      );
      for (const d of sorted) {
        await pushCandidate(d.provider, d.model, {
          ...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
          ...(d.capabilities ? { capabilities: d.capabilities } : {}),
        });
      }
    } else {
      await pushCandidate(identity.defaultProvider, identity.defaultModel);
      for (const entry of identity.allowedModels) {
        await pushCandidate(entry.provider, entry.model);
      }
    }

    const effectivePolicy: RoutingPolicy =
      pinnedSnapshot?.policy ?? identity.policy ?? deps.defaultPolicy ?? "default";

    const candidatePool = evalPinModel
      ? rawCandidates.filter((c) => c.model === requestedModel)
      : rawCandidates;

    const planRaw = planRoute({
      requestedModel,
      policy: effectivePolicy,
      candidates: candidatePool,
      configuredProviders,
      requiresTools: hasTools,
      requiresStream: wantsStream,
      nowMs: clock.now(),
    });
    const firstSelected = planRaw.selected[0];
    const plan = evalPinModel
      ? {
          ...planRaw,
          selected: firstSelected ? [firstSelected] : [],
          reason: firstSelected
            ? `Eval exact-model pin: ${firstSelected.provider}/${firstSelected.model} (cross-model fallback disabled).`
            : `Eval exact-model pin: requested model "${requestedModel}" is not enabled for this team.`,
        }
      : planRaw;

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
        cacheEligible,
        cacheSimilarity,
        cacheThreshold,
        cacheAgeMs,
        cacheExpiresAtIso,
        cacheReason,
        cacheSourceRevision,
        redactionCounts,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        costMicroInr: 0,
        usagePending: false,
        costStatus: "confirmed_zero",
        limitResetAtIso: null,
        policyDecision: "allowed",
        policyCode: "allowed",
        schemaValidationStatus:
          compiledValidator !== null ? "skipped_error" : "not_requested",
        repairAttempted: false,
        repairCostMicroInr: null,
        repairDurationMs: null,
        finalValidationStatus:
          compiledValidator !== null ? "skipped" : "not_requested",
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

    const validationMeta = {
      schemaStatus: (compiledValidator !== null
        ? "skipped_error"
        : "not_requested") as SchemaValidationStatus,
      finalStatus: (compiledValidator !== null
        ? "skipped"
        : "not_requested") as FinalValidationStatus,
      repairAttempted: false,
      repairCostMicroInr: null as number | null,
      repairDurationMs: null as number | null,
    };

    const traceState = { emitted: false };
    const emitTerminalEvent = (params: {
      gatewayStatus: TraceEventV2["gatewayStatus"];
      finishReason: string | null;
      errorCode: string | null;
      finalProvider: ProviderId | null;
      promptTokens: number | null;
      completionTokens: number | null;
      totalTokens: number | null;
      limitResetAtIso?: string | null;
    }) => {
      if (traceState.emitted) return;
      traceState.emitted = true;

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
        routeKey: pinnedRouteKey,
        routeVersion: pinnedRouteVersion,
        promptName: trustedPromptName,
        promptVersion: trustedPromptVersion,
        promptDigest: trustedPromptDigest,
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
        cacheEligible,
        cacheSimilarity,
        cacheThreshold,
        cacheAgeMs,
        cacheExpiresAtIso,
        cacheReason,
        cacheSourceRevision,
        redactionCounts,
        promptTokens: params.promptTokens,
        completionTokens: params.completionTokens,
        totalTokens: params.totalTokens,
        costMicroInr: anyPending || anyUnpriced ? null : aggregatedCostMicroInr,
        usagePending: anyPending,
        costStatus,
        limitResetAtIso: params.limitResetAtIso ?? null,
        policyDecision: "allowed" satisfies PolicyDecision,
        policyCode: "allowed",
        schemaValidationStatus: validationMeta.schemaStatus,
        repairAttempted: validationMeta.repairAttempted,
        repairCostMicroInr: validationMeta.repairCostMicroInr,
        repairDurationMs: validationMeta.repairDurationMs,
        finalValidationStatus: validationMeta.finalStatus,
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

    /**
     * Reserves independent budget capacity against the actual candidate and its pinned
     * pricing revision immediately before a real provider dispatch.
     */
    const reserveForDispatch = async (params: {
      attemptId: string;
      attemptKind: AttemptKind;
      candidate: RouteCandidate;
      price: PriceRevision | null;
      payload: ChatCompletionRequest;
    }): Promise<
      | { ok: true; reservation: ReservationHandle }
      | {
          ok: false;
          status: 429 | 503;
          code: string;
          type: string;
          message: string;
          retryAfterSeconds?: number;
          resetAtIso?: string;
        }
    > => {
      if (microInrLimit !== null && microInrLimit > 0 && !params.price) {
        anyUnpriced = true;
        return {
          ok: false,
          status: 503,
          code: "pricing_unavailable",
          type: "server_error",
          message:
            "Pricing revision is missing for this INR-capped candidate; dispatch rejected safely.",
        };
      }

      const estimate = estimateConservativeTokens({
        messages: params.payload.messages,
        tools: params.payload.tools,
        maxCompletionTokens: params.payload.max_tokens ?? maxCompletionTokens,
      });
      const estimatedMicroInr = params.price
        ? computeCostMicroInr({
            promptTokens: estimate.estimatedPromptTokens,
            completionTokens: estimate.maxCompletionTokens,
            price: params.price,
          })
        : 0;

      try {
        const res = await budgetLedger.reserve({
          teamId: identity.teamId,
          requestId,
          attemptId: params.attemptId,
          attemptKind: params.attemptKind,
          priceRevisionId: params.price?.id ?? null,
          fxRevision: params.price?.fxRevision ?? null,
          tokenLimit,
          microInrLimit,
          estimatedTokens: estimate.totalCeiling,
          estimatedMicroInr,
        });
        if (!res.allowed) {
          return {
            ok: false,
            status: 429,
            code: res.code,
            type: "rate_limit_error",
            message: res.message,
            retryAfterSeconds: res.retryAfterSeconds,
            resetAtIso: res.resetAtIso,
          };
        }
        return { ok: true, reservation: res.reservation };
      } catch {
        return {
          ok: false,
          status: 503,
          code: "budget_ledger_unavailable",
          type: "server_error",
          message:
            "Budget accounting ledger is unavailable; dispatch rejected safely.",
        };
      }
    };

    const settleAndFinalize = async (params: {
      attemptId: string;
      attemptKind: AttemptKind;
      reservation: ReservationHandle;
      candidate: RouteCandidate;
      price: PriceRevision | null;
      promptTokens: number | null;
      completionTokens: number | null;
      totalTokens: number | null;
      billable: boolean;
      uncertainOrMissingUsage: boolean;
    }): Promise<{
      status: "settled" | "pending" | "unpriced" | "not_billable";
      costMicroInr: number | null;
    }> => {
      try {
        const settled = await budgetLedger.settleAttempt({
          attemptId: params.attemptId,
          attemptKind: params.attemptKind,
          reservationId: params.reservation.id,
          teamId: identity.teamId,
          requestId,
          periodKey: params.reservation.periodKey,
          provider: params.candidate.provider,
          model: params.candidate.model,
          price: params.price,
          promptTokens: params.promptTokens,
          completionTokens: params.completionTokens,
          totalTokens: params.totalTokens,
          billable: params.billable,
          uncertainOrMissingUsage: params.uncertainOrMissingUsage,
        });
        recordSettlement(settled);
        // Only finalize if settled/not_billable/unpriced; pending holds stay locked durably!
        if (settled.status !== "pending") {
          await budgetLedger.finalizeReservation(params.reservation.id).catch(() => {
            // Leave open hold for reconciliation recovery if finalization fails.
          });
        }
        return settled;
      } catch {
        // Settlement storage failed: do NOT release reservation! Preserve hold for reconciliation.
        anyPending = true;
        return { status: "pending", costMicroInr: null };
      }
    };

    /**
     * Performs EXACTLY ONE semantic repair call for a completed response that failed
     * local Ajv JSON schema validation.
     * - Same approved model, NO executable tools.
     * - Fresh privacy redaction + blocked-topic check.
     * - Fresh independent budget reservation (attemptKind: "repair").
     * - Original request deadline, NO extra RPM charge, NO recursive repair loop.
     */
    const runSemanticRepair = async (params: {
      candidate: RouteCandidate;
      adapter: ProviderAdapter;
      price: PriceRevision | null;
      validator: CompiledSchemaValidator;
      diagnostics: readonly string[];
      responseFormatSpec: Record<string, unknown>;
    }): Promise<
      | {
          ok: true;
          body: Record<string, unknown>;
          content: string;
          finishReason: string;
          usage: {
            promptTokens: number | null;
            completionTokens: number | null;
            totalTokens: number | null;
          };
        }
      | {
          ok: false;
          status: number;
          code: string;
          type: string;
          message: string;
          retryAfterSeconds?: number;
          resetAtIso?: string;
        }
    > => {
      validationMeta.repairAttempted = true;

      const remainingMs = deadlineMs - clock.now();
      if (remainingMs <= 0) {
        validationMeta.schemaStatus = "invalid_failed";
        validationMeta.finalStatus = "invalid";
        return {
          ok: false,
          status: 504,
          code: "gateway_deadline_exceeded",
          type: "timeout_error",
          message: "Request deadline expired before schema repair could run.",
        };
      }

      const safeDiagnostics = params.diagnostics
        .slice(0, 6)
        .map((d) => sanitizeDiagnostic(d, 120))
        .join("; ");

      const repairBaseMessages = [
        ...outboundBase.messages,
        {
          role: "user",
          content: `Your previous response failed JSON schema validation (${params.validator.name}): ${safeDiagnostics}. Respond with ONLY a valid JSON object matching the required schema, with no prose or markdown fences.`,
        },
      ];

      // Remove tools completely during repair and force non-stream JSON completion.
      const repairPayloadCandidate: Record<string, unknown> = {
        model: params.candidate.model,
        messages: repairBaseMessages,
        stream: false,
        response_format: params.responseFormatSpec,
        ...(hasBudgetCap ? { max_tokens: maxCompletionTokens } : {}),
        ...(typeof outboundBase.temperature === "number"
          ? { temperature: outboundBase.temperature }
          : {}),
      };

      const repairRedaction = redactPayload(repairPayloadCandidate);
      addRedactionCounts(redactionCounts, repairRedaction.counts);
      const repairOutbound = repairRedaction.redacted as ChatCompletionRequest;

      const repairPolicy = checkBlockedTopics(repairOutbound, identity.blockedTopics);
      if (!repairPolicy.allowed) {
        validationMeta.schemaStatus = "invalid_failed";
        validationMeta.finalStatus = "invalid";
        return {
          ok: false,
          status: 403,
          code: "blocked_topic_policy",
          type: "policy_error",
          message: "Repair request was rejected by the team's blocked-topic policy.",
        };
      }

      const repairAttemptId = `att_${randomUUID()}`;
      const repairReserve = await reserveForDispatch({
        attemptId: repairAttemptId,
        attemptKind: "repair",
        candidate: params.candidate,
        price: params.price,
        payload: repairOutbound,
      });
      if (!repairReserve.ok) {
        validationMeta.schemaStatus = "invalid_failed";
        validationMeta.finalStatus = "invalid";
        return {
          ok: false,
          status: repairReserve.status,
          code: repairReserve.code,
          type: repairReserve.type,
          message: repairReserve.message,
          ...(repairReserve.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: repairReserve.retryAfterSeconds }
            : {}),
          ...(repairReserve.resetAtIso ? { resetAtIso: repairReserve.resetAtIso } : {}),
        };
      }

      const repairAbort = new AbortController();
      const onCallerAbort = () => repairAbort.abort(callerAbort.signal.reason);
      callerAbort.signal.addEventListener("abort", onCallerAbort, { once: true });
      const repairTimer = setTimeout(() => {
        repairAbort.abort(new DOMException("Repair timeout", "TimeoutError"));
      }, Math.max(1, remainingMs));

      const repairStartMs = clock.now();
      const repairRes = await params.adapter.chatCompletions(repairOutbound, {
        signal: repairAbort.signal,
        requestId,
      });
      clearTimeout(repairTimer);
      callerAbort.signal.removeEventListener("abort", onCallerAbort);
      const repairDurationMs = Math.max(0, clock.now() - repairStartMs);
      validationMeta.repairDurationMs = repairDurationMs;

      if (!repairRes.ok) {
        const uncertain =
          repairRes.error.uncertainAfterDispatch === true || isCallerAborted();
        await settleAndFinalize({
          attemptId: repairAttemptId,
          attemptKind: "repair",
          reservation: repairReserve.reservation,
          candidate: params.candidate,
          price: params.price,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          billable: uncertain,
          uncertainOrMissingUsage: uncertain,
        });
        recordedAttempts.push({
          attemptId: repairAttemptId,
          ordinal: recordedAttempts.length + 1,
          attemptKind: "repair",
          provider: params.candidate.provider,
          model: params.candidate.model,
          statusCode: repairRes.error.statusCode,
          durationMs: repairDurationMs,
          timeToFirstTokenMs: null,
          outcome: repairRes.error.outcome,
          errorCode: repairRes.error.errorCode,
          isFallback: false,
          synthetic: false,
        });
        validationMeta.schemaStatus = "invalid_failed";
        validationMeta.finalStatus = "invalid";
        return {
          ok: false,
          status: isCallerAborted() ? 499 : repairRes.error.statusCode,
          code: isCallerAborted() ? "client_cancelled" : repairRes.error.errorCode,
          type: "upstream_error",
          message: isCallerAborted()
            ? "Request cancelled during schema repair."
            : "Schema repair attempt failed at upstream provider.",
        };
      }

      if (repairRes.mode !== "json") {
        await settleAndFinalize({
          attemptId: repairAttemptId,
          attemptKind: "repair",
          reservation: repairReserve.reservation,
          candidate: params.candidate,
          price: params.price,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          billable: true,
          uncertainOrMissingUsage: true,
        });
        validationMeta.schemaStatus = "invalid_failed";
        validationMeta.finalStatus = "invalid";
        return {
          ok: false,
          status: 502,
          code: "schema_repair_unexpected_mode",
          type: "upstream_error",
          message: "Schema repair returned an unexpected response format.",
        };
      }

      const settledRepair = await settleAndFinalize({
        attemptId: repairAttemptId,
        attemptKind: "repair",
        reservation: repairReserve.reservation,
        candidate: params.candidate,
        price: params.price,
        promptTokens: repairRes.usage.promptTokens,
        completionTokens: repairRes.usage.completionTokens,
        totalTokens: repairRes.usage.totalTokens,
        billable: true,
        uncertainOrMissingUsage:
          repairRes.usage.promptTokens === null ||
          repairRes.usage.completionTokens === null,
      });
      validationMeta.repairCostMicroInr = settledRepair.costMicroInr;

      recordedAttempts.push({
        attemptId: repairAttemptId,
        ordinal: recordedAttempts.length + 1,
        attemptKind: "repair",
        provider: params.candidate.provider,
        model: params.candidate.model,
        statusCode: repairRes.statusCode,
        durationMs: repairDurationMs,
        timeToFirstTokenMs: null,
        outcome: "ok",
        errorCode: null,
        isFallback: false,
        synthetic: false,
      });

      const repairedChoice = extractChoiceContent(repairRes.body);
      if (repairedChoice.refused) {
        validationMeta.schemaStatus = "refused";
        validationMeta.finalStatus = "refused";
        return {
          ok: false,
          status: 502,
          code: "schema_validation_failed",
          type: "validation_error",
          message:
            "Model refused the schema repair request; no valid JSON output produced.",
        };
      }

      const repairedValidation = validateJsonOutput(
        repairedChoice.content,
        params.validator,
      );
      if (!repairedValidation.valid) {
        validationMeta.schemaStatus = "invalid_failed";
        validationMeta.finalStatus = "invalid";
        return {
          ok: false,
          status: 502,
          code: "schema_validation_failed",
          type: "validation_error",
          message:
            "Model output remained invalid against the requested JSON schema after one repair attempt.",
        };
      }

      validationMeta.schemaStatus = "invalid_repaired";
      validationMeta.finalStatus = "valid";
      return {
        ok: true,
        body: repairRes.body,
        content: repairedValidation.rawJson,
        finishReason: repairedChoice.finishReason ?? "stop",
        usage: repairRes.usage,
      };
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

        // Chaos hook: request-scoped synthetic failure; zero charge, zero reservation, zero breaker impact.
        if (chaosFailProvider === candidate.provider) {
          const attemptId = `att_${randomUUID()}`;
          recordedAttempts.push({
            attemptId,
            ordinal: recordedAttempts.length + 1,
            attemptKind: idx > 0 ? "fallback" : "primary",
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
          const attemptKind: AttemptKind =
            idx > 0 ? "fallback" : localTry > 1 ? "retry" : "primary";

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
            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              attemptKind,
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

          const attemptId = `att_${randomUUID()}`;
          const candidateOutbound: ChatCompletionRequest = {
            ...outboundBase,
            model: candidate.model,
          };

          // Phase A fix: reserve independently for THIS candidate and pinned price revision
          // immediately before real provider dispatch!
          const reserveOutcome = await reserveForDispatch({
            attemptId,
            attemptKind,
            candidate,
            price: candidatePrice,
            payload: candidateOutbound,
          });
          if (!reserveOutcome.ok) {
            await breaker.recordSuccess(cbKey, {
              epoch: acquire.epoch,
              probeLeaseToken: acquire.probeLeaseToken,
            }).catch(() => {
              // Do not penalize provider health on local budget/pricing rejection.
            });
            emitTerminalEvent({
              gatewayStatus: "error",
              finishReason: null,
              errorCode: reserveOutcome.code,
              finalProvider: null,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              limitResetAtIso: reserveOutcome.resetAtIso ?? null,
            });
            return await sendError(
              reply,
              reserveOutcome.status,
              requestId,
              reserveOutcome.code,
              reserveOutcome.type,
              reserveOutcome.message,
              {
                ...(reserveOutcome.retryAfterSeconds !== undefined
                  ? { retryAfterSeconds: reserveOutcome.retryAfterSeconds }
                  : {}),
                ...(reserveOutcome.resetAtIso
                  ? { resetAtIso: reserveOutcome.resetAtIso }
                  : {}),
              },
            );
          }
          const reservation = reserveOutcome.reservation;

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
            const left = Math.max(
              1,
              Math.min(idleTimeoutMs, deadlineMs - clock.now()),
            );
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

          const attemptStartMs = clock.now();
          const result = await adapter.chatCompletions(candidateOutbound, {
            signal: attemptAbort.signal,
            requestId,
          });

          if (!result.ok) {
            clearAttemptTimers();
            const durationMs = Math.max(0, clock.now() - attemptStartMs);
            // Phase A fix: timeouts, network loss, unreadable 2xx responses, and post-dispatch
            // cancellation are UNCERTAIN and retain a durable pending_hold!
            const uncertain =
              result.error.uncertainAfterDispatch === true || isCallerAborted();

            await settleAndFinalize({
              attemptId,
              attemptKind,
              reservation,
              candidate,
              price: candidatePrice,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              billable: uncertain,
              uncertainOrMissingUsage: uncertain,
            });

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              attemptKind,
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
            await settleAndFinalize({
              attemptId,
              attemptKind,
              reservation,
              candidate,
              price: candidatePrice,
              promptTokens: result.usage.promptTokens,
              completionTokens: result.usage.completionTokens,
              totalTokens: result.usage.totalTokens,
              billable: true,
              uncertainOrMissingUsage:
                result.usage.promptTokens === null ||
                result.usage.completionTokens === null,
            });

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              attemptKind,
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

            // Non-schema request: populate approved FAQ cache ONLY when exact canonical answer is verified!
            if (compiledValidator === null || parsedFormat.kind !== "json_schema") {
              if (pendingCacheWrite && deps.semanticCacheStore) {
                const choice = extractChoiceContent(result.body);
                const contentStr = choice.content ?? "";
                if (!choice.refused && choice.finishReason === "stop" && contentStr.trim().length > 0) {
                  try {
                    const matchedFaq = await deps.semanticCacheStore.findApprovedFaqForAnswer({
                      teamId: pendingCacheWrite.partition.teamId,
                      environment: pendingCacheWrite.partition.environment,
                      routeKey: pendingCacheWrite.partition.routeKey,
                      locale: pendingCacheWrite.partition.locale,
                      knowledgeRevision: pendingCacheWrite.partition.knowledgeRevision,
                      answerText: contentStr,
                    });
                    if (matchedFaq) {
                      const nowMs = clock.now();
                      const stored = await deps.semanticCacheStore.store({
                        partition: pendingCacheWrite.partition,
                        approvedFaqId: matchedFaq.id,
                        configRevision: pendingCacheWrite.configRevision,
                        approvedSourceRevision: `${pendingCacheWrite.sourceRevision}|faq:${matchedFaq.id}`,
                        sanitizedQuestion: pendingCacheWrite.question,
                        approvedAnswer: matchedFaq.canonicalAnswer,
                        responseModel: candidate.model,
                        embedding: pendingCacheWrite.embedding,
                        createdAtMs: nowMs,
                        expiresAtMs: nowMs + pendingCacheWrite.ttlSeconds * 1000,
                      });
                      if (stored) {
                        cacheExpiresAtIso = new Date(stored.expiresAtMs).toISOString();
                        cacheSourceRevision = stored.approvedSourceRevision;
                      }
                    } else {
                      cacheReason = "Completed answer did not match an active approved FAQ record; not cached.";
                    }
                  } catch {
                    // Never fail live response on cache write error.
                  }
                }
              }
              emitTerminalEvent({
                gatewayStatus: "delivered",
                finishReason: result.finishReason,
                errorCode: null,
                finalProvider: candidate.provider,
                promptTokens: result.usage.promptTokens,
                completionTokens: result.usage.completionTokens,
                totalTokens: result.usage.totalTokens,
              });
              reply.header("x-veyra-cache", cacheDecision);
              return await reply
                .code(200)
                .header("x-request-id", requestId)
                .send(result.body);
            }

            // Schema-constrained JSON response: validate locally even if provider enforces natively.
            const firstChoice = extractChoiceContent(result.body);
            if (firstChoice.refused) {
              validationMeta.schemaStatus = "refused";
              validationMeta.finalStatus = "refused";
              emitTerminalEvent({
                gatewayStatus: "delivered",
                finishReason: firstChoice.finishReason,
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

            const firstCheck = validateJsonOutput(
              firstChoice.content,
              compiledValidator,
            );
            if (firstCheck.valid) {
              validationMeta.schemaStatus = "valid";
              validationMeta.finalStatus = "valid";
              emitTerminalEvent({
                gatewayStatus: "delivered",
                finishReason: firstChoice.finishReason,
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

            // Perform EXACTLY ONE automatic semantic repair attempt on the same approved model.
            const repairOutcome = await runSemanticRepair({
              candidate,
              adapter,
              price: candidatePrice,
              validator: compiledValidator,
              diagnostics: firstCheck.diagnostics,
              responseFormatSpec: parsedFormat.spec as unknown as Record<string, unknown>,
            });
            if (!repairOutcome.ok) {
              emitTerminalEvent({
                gatewayStatus: "error",
                finishReason: null,
                errorCode: repairOutcome.code,
                finalProvider: candidate.provider,
                promptTokens: result.usage.promptTokens,
                completionTokens: result.usage.completionTokens,
                totalTokens: result.usage.totalTokens,
                limitResetAtIso: repairOutcome.resetAtIso ?? null,
              });
              return await sendError(
                reply,
                repairOutcome.status,
                requestId,
                repairOutcome.code,
                repairOutcome.type,
                repairOutcome.message,
                {
                  ...(repairOutcome.retryAfterSeconds !== undefined
                    ? { retryAfterSeconds: repairOutcome.retryAfterSeconds }
                    : {}),
                  ...(repairOutcome.resetAtIso
                    ? { resetAtIso: repairOutcome.resetAtIso }
                    : {}),
                },
              );
            }

            emitTerminalEvent({
              gatewayStatus: "delivered",
              finishReason: repairOutcome.finishReason,
              errorCode: null,
              finalProvider: candidate.provider,
              promptTokens: repairOutcome.usage.promptTokens,
              completionTokens: repairOutcome.usage.completionTokens,
              totalTokens: repairOutcome.usage.totalTokens,
            });
            return await reply
              .code(200)
              .header("x-request-id", requestId)
              .send(repairOutcome.body);
          }

          // Streaming:
          // - Schema-constrained streaming buffers privately until validated (never precommits HTTP 200 on invalid output).
          // - Ordinary streaming stays strictly incremental!
          if (compiledValidator !== null && parsedFormat.kind === "json_schema") {
            const parser = new IncrementalSseParser();
            const accumulator = new StreamAccumulator(result.startedAtMs);
            const reader = result.responseStream.getReader();
            const allEvents: ParsedSseEvent[] = [];
            const bufState = {
              failed: false,
              errorCode: "stream_truncated",
              sawDone: false,
            };

            try {
              let chunk = await reader.read();
              while (!chunk.done) {
                clearFirstEventTimer();
                resetIdleTimer();
                const events = parser.push(chunk.value);
                for (const ev of events) {
                  accumulator.recordEvent(ev, performance.now());
                  allEvents.push(ev);
                  if (ev.isDone) bufState.sawDone = true;
                }
                if (bufState.sawDone) break;
                chunk = await reader.read();
              }
              const trailing = parser.flush();
              for (const ev of trailing) {
                accumulator.recordEvent(ev, performance.now());
                allEvents.push(ev);
                if (ev.isDone) bufState.sawDone = true;
              }
              const summary = accumulator.getSummary();
              if (!bufState.sawDone && summary.finishReason === null) {
                bufState.failed = true;
                bufState.errorCode = "stream_truncated";
              }
            } catch {
              bufState.failed = true;
              bufState.errorCode = isCallerAborted()
                ? "stream_client_cancelled"
                : attemptAbort.signal.aborted
                  ? "stream_timeout"
                  : "stream_interrupted";
              try {
                await reader.cancel();
              } catch {
                // Ignore cancel errors.
              }
            } finally {
              clearAttemptTimers();
            }

            const summary = accumulator.getSummary();
            if (bufState.failed) {
              await settleAndFinalize({
                attemptId,
                attemptKind,
                reservation,
                candidate,
                price: candidatePrice,
                promptTokens: summary.usage.promptTokens,
                completionTokens: summary.usage.completionTokens,
                totalTokens: summary.usage.totalTokens,
                billable: true,
                uncertainOrMissingUsage: true,
              });
              recordedAttempts.push({
                attemptId,
                ordinal: recordedAttempts.length + 1,
                attemptKind,
                provider: candidate.provider,
                model: candidate.model,
                statusCode: 502,
                durationMs: Math.max(0, clock.now() - attemptStartMs),
                timeToFirstTokenMs: summary.timeToFirstTokenMs,
                outcome: "interrupted",
                errorCode: bufState.errorCode,
                isFallback: idx > 0,
                synthetic: false,
              });
              if (!isCallerAborted()) {
                await breaker.recordTransientFailure(cbKey, {
                  epoch: acquire.epoch,
                  probeLeaseToken: acquire.probeLeaseToken,
                });
              }
              validationMeta.schemaStatus = "interrupted";
              validationMeta.finalStatus = "interrupted";
              emitTerminalEvent({
                gatewayStatus: "interrupted",
                finishReason: summary.finishReason,
                errorCode: bufState.errorCode,
                finalProvider: candidate.provider,
                promptTokens: summary.usage.promptTokens,
                completionTokens: summary.usage.completionTokens,
                totalTokens: summary.usage.totalTokens,
              });
              return await sendError(
                reply,
                502,
                requestId,
                bufState.errorCode,
                "upstream_error",
                "Stream interrupted before schema validation could complete.",
              );
            }

            await breaker.recordSuccess(cbKey, {
              epoch: acquire.epoch,
              probeLeaseToken: acquire.probeLeaseToken,
            });
            await settleAndFinalize({
              attemptId,
              attemptKind,
              reservation,
              candidate,
              price: candidatePrice,
              promptTokens: summary.usage.promptTokens,
              completionTokens: summary.usage.completionTokens,
              totalTokens: summary.usage.totalTokens,
              billable: true,
              uncertainOrMissingUsage:
                summary.usage.promptTokens === null ||
                summary.usage.completionTokens === null,
            });
            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              attemptKind,
              provider: candidate.provider,
              model: candidate.model,
              statusCode: result.statusCode,
              durationMs: Math.max(0, clock.now() - attemptStartMs),
              timeToFirstTokenMs: summary.timeToFirstTokenMs,
              outcome: "ok",
              errorCode: null,
              isFallback: idx > 0,
              synthetic: false,
            });

            const extracted = extractStreamContentAndRefusal(allEvents);
            if (extracted.refused) {
              validationMeta.schemaStatus = "refused";
              validationMeta.finalStatus = "refused";
              emitTerminalEvent({
                gatewayStatus: "delivered",
                finishReason: summary.finishReason ?? "content_filter",
                errorCode: null,
                finalProvider: candidate.provider,
                promptTokens: summary.usage.promptTokens,
                completionTokens: summary.usage.completionTokens,
                totalTokens: summary.usage.totalTokens,
              });
              reply.hijack();
              reply.raw.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
                "x-accel-buffering": "no",
                "x-request-id": requestId,
              });
              reply.raw.end(
                buildValidatedSsePayload({
                  requestId,
                  model: candidate.model,
                  content: "",
                  finishReason: summary.finishReason ?? "content_filter",
                  usage: summary.usage,
                }),
              );
              return;
            }

            const check = validateJsonOutput(extracted.content, compiledValidator);
            let finalContent = check.valid ? check.rawJson : "";
            let finalFinish = summary.finishReason ?? "stop";
            let finalUsage = summary.usage;

            if (check.valid) {
              validationMeta.schemaStatus = "valid";
              validationMeta.finalStatus = "valid";
            } else {
              const repairOutcome = await runSemanticRepair({
                candidate,
                adapter,
                price: candidatePrice,
                validator: compiledValidator,
                diagnostics: check.diagnostics,
                responseFormatSpec: parsedFormat.spec as unknown as Record<string, unknown>,
              });
              if (!repairOutcome.ok) {
                emitTerminalEvent({
                  gatewayStatus: "error",
                  finishReason: null,
                  errorCode: repairOutcome.code,
                  finalProvider: candidate.provider,
                  promptTokens: summary.usage.promptTokens,
                  completionTokens: summary.usage.completionTokens,
                  totalTokens: summary.usage.totalTokens,
                  limitResetAtIso: repairOutcome.resetAtIso ?? null,
                });
                return await sendError(
                  reply,
                  repairOutcome.status,
                  requestId,
                  repairOutcome.code,
                  repairOutcome.type,
                  repairOutcome.message,
                  {
                    ...(repairOutcome.retryAfterSeconds !== undefined
                      ? { retryAfterSeconds: repairOutcome.retryAfterSeconds }
                      : {}),
                    ...(repairOutcome.resetAtIso
                      ? { resetAtIso: repairOutcome.resetAtIso }
                      : {}),
                  },
                );
              }
              finalContent = repairOutcome.content;
              finalFinish = repairOutcome.finishReason;
              finalUsage = repairOutcome.usage;
            }

            emitTerminalEvent({
              gatewayStatus: "delivered",
              finishReason: finalFinish,
              errorCode: null,
              finalProvider: candidate.provider,
              promptTokens: finalUsage.promptTokens,
              completionTokens: finalUsage.completionTokens,
              totalTokens: finalUsage.totalTokens,
            });
            reply.hijack();
            reply.raw.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              connection: "keep-alive",
              "x-accel-buffering": "no",
              "x-request-id": requestId,
            });
            reply.raw.end(
              buildValidatedSsePayload({
                requestId,
                model: candidate.model,
                content: finalContent,
                finishReason: finalFinish,
                usage: finalUsage,
              }),
            );
            return;
          }

          // Ordinary streaming: wait for FIRST valid forwardable SSE event (heartbeats do NOT clear firstEventTimer!).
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
            const uncertain =
              preCommit.errorCode === "stream_first_event_timeout" ||
              preCommit.errorCode === "stream_error_before_commit" ||
              isCallerAborted();

            await settleAndFinalize({
              attemptId,
              attemptKind,
              reservation,
              candidate,
              price: candidatePrice,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              billable: uncertain,
              uncertainOrMissingUsage: uncertain,
            });

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              attemptKind,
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

            lastErrorStatus = 502;
            lastErrorCode = preCommit.errorCode;
            lastErrorMessage = `Upstream stream (${candidate.provider}) failed before emitting content.`;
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

            await settleAndFinalize({
              attemptId,
              attemptKind,
              reservation,
              candidate,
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

            recordedAttempts.push({
              attemptId,
              ordinal: recordedAttempts.length + 1,
              attemptKind,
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
    }
  });

  return app;
}
