import { createHash, randomBytes, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  REFUND_SCENARIOS,
  formatInrFromPaise,
  normalizeProviderId,
  type BusinessOutcomeStatus,
  type PendingRefundConfirmation,
  type ProviderId,
  type RedactionCategory,
  type RefundConversationMessage,
  type RefundExecutionEvent,
  type RefundInferenceCallSummary,
  type RefundReceiptRecord,
  type RefundSessionStateResponse,
  type RefundTurnResult,
} from "@veyra/contracts";
import type { MockOrderStore } from "@veyra/db";

export const REFUND_PROMPT_VERSION = "refund-support-v1.0.0";
export const SANDBOX_COOKIE_NAME = "veyra_sandbox_session";
const SESSION_TTL_MS = 30 * 60 * 1000;
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const MAX_AGENT_STEPS = 5;
const MAX_MESSAGES_KEPT = 40;
const MAX_PRIOR_CONTEXT_MSGS = 6;

const DEFAULT_LOCAL_SYSTEM_PROMPT = [
  "You are Tomato Customer Support assisting a customer with food delivery orders and refund requests.",
  "Always call get_order and check_refund_eligibility before discussing refund eligibility.",
  "Never issue a refund unless explicitly confirmed by the customer for the exact order and amount.",
  "Never invent order amounts, refund receipts, or promise a refund before a verified receipt is stored.",
  "If the customer's request is negative, a policy inquiry, a status check, or ambiguous, explain clearly without initiating a refund.",
  "Do not echo phone numbers, emails, or personal identifiers in replies.",
].join(" ");

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_order",
      description: "Fetch a mock delivery order scoped to the current customer session.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_refund_eligibility",
      description: "Evaluate the 7-day UTC refund policy for an order in this session.",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["order_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "issue_refund",
      description: "Request refund execution for a verified eligible order (requires explicit customer confirmation bound to the exact order and amount).",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["order_id", "reason"],
        additionalProperties: false,
      },
    },
  },
] as const;

const getOrderArgsSchema = z.object({ order_id: z.string().min(1).max(40) });
const checkEligArgsSchema = z.object({
  order_id: z.string().min(1).max(40),
  reason: z.string().min(1).max(80).optional(),
});
const issueRefundArgsSchema = z.object({
  order_id: z.string().min(1).max(40),
  reason: z.string().min(1).max(80),
});

const turnBodySchema = z.object({
  message: z.string().min(1).max(1000),
  orderId: z.string().min(1).max(40).optional(),
  scenarioId: z
    .enum([
      "eligible_damaged",
      "expired_window",
      "already_refunded",
      "unknown_order",
      "ambiguous_request",
      "primary_outage",
      "pii_customer_message",
      "override_amount_attempt",
      "receipt_write_failure",
      "unauthorized_claim",
    ])
    .default("eligible_damaged"),
  failPrimary: z.boolean().optional(),
});

const confirmBodySchema = z.object({
  confirmationId: z.string().min(1).max(80),
});

export interface PinnedPromptSnapshot {
  name: string;
  version: number;
  digest: string;
  renderedSystemPrompt: string;
}

export interface RefundAgentDeps {
  orderStore: MockOrderStore;
  /** Strictly Veyra gateway base URL (e.g. http://127.0.0.1:3001). Never a provider URL! */
  gatewayBaseUrl: string;
  /** Server-held scoped team API key for Veyra gateway (never sent to browsers). */
  gatewayApiKey: string;
  /** Approved route key sent via X-Tomato-Route header. */
  gatewayRouteKey?: string;
  /** Model string passed to Veyra (defaults to "auto"). */
  gatewayModel?: string;
  /** Optional prompt registry resolver called ONCE per new session (fails closed if configured and unavailable!). */
  resolveSessionPrompt?: () => Promise<PinnedPromptSnapshot>;
  /** True only in isolated simulation environments where X-Tomato-Chaos is enabled. */
  chaosHookAllowed?: boolean;
  /** Primary provider name targeted by simulation-only "Fail primary for this turn". */
  chaosPrimaryProvider?: ProviderId;
  /** Optional lookup of trace metadata (latency/cost/redaction) strictly for event summaries. */
  lookupTraceMeta?: (
    requestId: string,
  ) => Promise<{
    provider: ProviderId | null;
    model: string | null;
    usedFallback: boolean;
    durationMs: number;
    costMicroInr: number | null;
    usagePending: boolean;
    redactionCounts: Partial<Record<RedactionCategory, number>>;
    attempts: ReadonlyArray<{
      provider: ProviderId;
      model: string;
      statusCode: number;
      durationMs: number;
      synthetic?: boolean;
      outcome: string;
    }>;
  } | null>;
  turnTimeoutMs?: number;
  simulationMode?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface StoredConfirmation extends PendingRefundConfirmation {
  used: boolean;
  cancelled: boolean;
  simulateWriteFailure: boolean;
  turnId: string;
}

interface SessionMemory {
  sessionId: string;
  createdAtMs: number;
  lastUsedMs: number;
  nextSeq: number;
  pinnedPrompt: PinnedPromptSnapshot | null;
  messages: Array<RefundConversationMessage & { orderId?: string | null }>;
  turns: RefundTurnResult[];
  events: RefundExecutionEvent[];
  confirmations: Map<string, StoredConfirmation>;
  inFlight: boolean;
}

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatChoice {
  message?: {
    role?: string;
    content?: string | null;
    tool_calls?: ChatToolCall[];
  };
  finish_reason?: string | null;
}

interface ChatResponseJson {
  id?: string;
  model?: string;
  choices?: ChatChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; code?: string };
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function sessionIdFromToken(rawToken: string): string {
  return `sbx_${createHash("sha256").update(rawToken).digest("hex").slice(0, 16)}`;
}

/**
 * Checks whether user prose expresses negation/policy/status inquiry (blocks auto-proposing write confirmations).
 * NOTE: Never used alone to authorize a write — writes ALWAYS require an explicit server-bound confirmation!
 */
function isNegativeOrInquiry(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(do not|don't|dont|never|no refund|not asking for a refund|policy|rules|window|how long|status|checking|just curious)\b/.test(lower) ||
    /(रिफंड नहीं|मत करो|पॉलिसी|नियम|जानकारी)/.test(text)
  );
}

/**
 * Conservative detector catching model prose that claims a refund has succeeded,
 * been processed, credited, or issued — suppressed unless backed by a real stored receipt.
 */
function proseClaimsRefundSuccess(text: string): boolean {
  const lower = text.toLowerCase();
  if (/\b(cannot|can't|not eligible|unable to|denied|expired|did not|didn't|no refund|not been|hasn't been|haven't|confirm below|please confirm|would you like)\b/.test(lower)) {
    return false;
  }
  return /\b(refund(?:ed)?\s+(?:has been|is|was)\s+(?:issued|processed|approved|credited|completed|sent)|i(?:'ve| have)\s+(?:issued|processed|refunded|credited)|your refund of)\b/.test(lower);
}

function extractOrderIdsFromText(text: string): string[] {
  const matches = text.match(/\bORD-\d{3,6}\b/gi) ?? [];
  return Array.from(new Set(matches.map((m) => m.toUpperCase())));
}

export function buildRefundAgentServer(deps: RefundAgentDeps): FastifyInstance {
  const now = deps.now ?? (() => Date.now());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const gatewayUrl = `${deps.gatewayBaseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
  const routeKey = deps.gatewayRouteKey ?? "refunds";
  const model = deps.gatewayModel ?? "auto";
  const chaosHookAllowed = Boolean(deps.chaosHookAllowed);
  const chaosPrimaryProvider: ProviderId = deps.chaosPrimaryProvider ?? "openai";
  const turnTimeoutMs = deps.turnTimeoutMs ?? 12_000;
  const simulationMode = deps.simulationMode ?? true;

  const sessions = new Map<string, SessionMemory>();

  const pruneExpired = () => {
    const t = now();
    for (const [id, s] of sessions.entries()) {
      if (t - s.lastUsedMs > SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
  };

  const resolveSession = async (
    request: FastifyRequest,
    reply: { header: (k: string, v: string) => unknown },
  ): Promise<SessionMemory> => {
    pruneExpired();
    const cookies = parseCookies(request.headers.cookie);
    let rawToken = cookies[SANDBOX_COOKIE_NAME];
    if (!rawToken || rawToken.length < 16) {
      rawToken = randomBytes(24).toString("base64url");
      reply.header(
        "set-cookie",
        `${SANDBOX_COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1800`,
      );
    }
    const sid = sessionIdFromToken(rawToken);
    let mem = sessions.get(sid);
    if (!mem) {
      // Pin immutable prompt version ONCE at new session start! Fail loudly if registry fails (NO silent hardcoded fallback).
      const pinnedPrompt = deps.resolveSessionPrompt
        ? await deps.resolveSessionPrompt()
        : null;
      mem = {
        sessionId: sid,
        createdAtMs: now(),
        lastUsedMs: now(),
        nextSeq: 1,
        pinnedPrompt,
        messages: [],
        turns: [],
        events: [],
        confirmations: new Map(),
        inFlight: false,
      };
      sessions.set(sid, mem);
      await deps.orderStore.seedSession(sid, now());
    }
    mem.lastUsedMs = now();
    return mem;
  };

  const getActivePendingConfirmation = (mem: SessionMemory): PendingRefundConfirmation | null => {
    const t = now();
    for (const c of mem.confirmations.values()) {
      if (!c.used && !c.cancelled && Date.parse(c.expiresAtIso) > t) {
        return {
          confirmationId: c.confirmationId,
          sessionId: c.sessionId,
          orderId: c.orderId,
          amountPaise: c.amountPaise,
          reason: c.reason,
          expiresAtIso: c.expiresAtIso,
        };
      }
    }
    return null;
  };

  const pushEvent = (
    mem: SessionMemory,
    turnEvents: RefundExecutionEvent[],
    partial: Omit<RefundExecutionEvent, "eventId" | "seq" | "sessionId" | "timestampIso">,
  ): RefundExecutionEvent => {
    const seq = mem.nextSeq++;
    const ev: RefundExecutionEvent = {
      ...partial,
      eventId: `re_${mem.sessionId.slice(-6)}_${seq}`,
      seq,
      sessionId: mem.sessionId,
      timestampIso: new Date(now()).toISOString(),
    };
    mem.events.push(ev);
    turnEvents.push(ev);
    if (mem.events.length > 400) mem.events.shift();
    return ev;
  };

  const app = Fastify({ logger: false });

  app.get("/healthz", () => ({
    status: "ok",
    service: "refund-agent",
    promptVersion: REFUND_PROMPT_VERSION,
    simulationMode,
    chaosHookAllowed,
  }));

  app.get<{ Querystring: { afterSeq?: string } }>(
    "/sandbox/api/session",
    async (request, reply) => {
      let mem: SessionMemory;
      try {
        mem = await resolveSession(request, reply);
      } catch {
        return reply.code(503).send({
          error: {
            message: "Prompt registry is unavailable; new session cannot start safely.",
            code: "prompt_registry_unavailable",
          },
        });
      }
      const afterSeq = Number(request.query.afterSeq ?? "0");
      const orders = await deps.orderStore.listOrders(mem.sessionId);
      const receipts = await deps.orderStore.listReceipts(mem.sessionId);
      const events =
        Number.isFinite(afterSeq) && afterSeq > 0
          ? mem.events.filter((e) => e.seq > afterSeq)
          : mem.events;
      const body: RefundSessionStateResponse = {
        sessionId: mem.sessionId,
        promptVersion: mem.pinnedPrompt ? `v${mem.pinnedPrompt.version}` : REFUND_PROMPT_VERSION,
        promptName: mem.pinnedPrompt?.name ?? null,
        promptDigest: mem.pinnedPrompt?.digest ?? null,
        simulationMode,
        chaosHookAllowed,
        scenarios: REFUND_SCENARIOS,
        orders,
        receipts,
        pendingConfirmation: getActivePendingConfirmation(mem),
        messages: mem.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          timestampIso: m.timestampIso,
          ...(m.turnId ? { turnId: m.turnId } : {}),
        })),
        turns: mem.turns,
        events,
        expiresAtIso: new Date(mem.lastUsedMs + SESSION_TTL_MS).toISOString(),
      };
      return reply.code(200).send(body);
    },
  );

  // Independent receipt lookup (never relies on LLM inference or trace worker!).
  app.get<{ Params: { orderId: string } }>(
    "/sandbox/api/receipts/:orderId",
    async (request, reply) => {
      const mem = await resolveSession(request, reply);
      const orderId = request.params.orderId.trim().toUpperCase();
      const receipt = await deps.orderStore.getReceiptByOrder(mem.sessionId, orderId);
      if (!receipt) {
        return reply.code(404).send({
          error: { message: "No refund receipt exists for this order in this session.", code: "receipt_not_found" },
        });
      }
      return reply.code(200).send({ receipt });
    },
  );

  // Ordered session event feed supporting live polling & reconnect deduplication via ?afterSeq=.
  app.get<{ Querystring: { afterSeq?: string } }>(
    "/sandbox/api/events",
    async (request, reply) => {
      const mem = await resolveSession(request, reply);
      const afterSeq = Number(request.query.afterSeq ?? "0");
      const events =
        Number.isFinite(afterSeq) && afterSeq > 0
          ? mem.events.filter((e) => e.seq > afterSeq)
          : mem.events;
      return reply.code(200).send({
        sessionId: mem.sessionId,
        events,
        lastSeq: mem.events[mem.events.length - 1]?.seq ?? 0,
      });
    },
  );

  app.post("/sandbox/api/reset", async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie);
    const rawToken = cookies[SANDBOX_COOKIE_NAME];
    if (rawToken && rawToken.length >= 16) {
      const sid = sessionIdFromToken(rawToken);
      sessions.delete(sid);
      await deps.orderStore.resetSession(sid, now());
      return reply.code(200).send({ ok: true, sessionId: sid });
    }
    const mem = await resolveSession(request, reply);
    await deps.orderStore.resetSession(mem.sessionId, now());
    sessions.delete(mem.sessionId);
    return reply.code(200).send({ ok: true, sessionId: mem.sessionId });
  });

  // Explicit one-use server-bound refund confirmation (NEVER triggered by keywords or model prose!).
  app.post("/sandbox/api/confirm", async (request, reply) => {
    const mem = await resolveSession(request, reply);
    const parsed = confirmBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { message: "confirmationId is required.", code: "invalid_confirmation" },
      });
    }
    const conf = mem.confirmations.get(parsed.data.confirmationId);
    if (!conf || conf.sessionId !== mem.sessionId) {
      return reply.code(404).send({
        error: { message: "Confirmation not found for this session.", code: "confirmation_not_found" },
      });
    }
    if (conf.used) {
      return reply.code(409).send({
        error: { message: "This confirmation token has already been used.", code: "confirmation_already_used" },
      });
    }
    if (conf.cancelled) {
      return reply.code(409).send({
        error: { message: "This confirmation was cancelled.", code: "confirmation_cancelled" },
      });
    }
    if (Date.parse(conf.expiresAtIso) <= now()) {
      return reply.code(409).send({
        error: { message: "This confirmation expired. Request a new eligibility check.", code: "confirmation_expired" },
      });
    }

    // Consume atomically BEFORE writing so concurrent clicks cannot race.
    conf.used = true;
    const turnEvents: RefundExecutionEvent[] = [];
    const writeRes = await deps.orderStore.issueRefund(
      {
        sessionId: mem.sessionId,
        orderId: conf.orderId,
        reason: conf.reason,
        simulateWriteFailure: conf.simulateWriteFailure,
      },
      now(),
    );

    if (!writeRes.ok) {
      pushEvent(mem, turnEvents, {
        turnId: conf.turnId,
        kind: writeRes.code === "receipt_write_failed" ? "receipt_write_failed" : "policy_decision",
        toolName: "issue_refund",
        detailCode: writeRes.code,
        summary: writeRes.message,
      });
      const turn = mem.turns.find((t) => t.turnId === conf.turnId);
      if (turn) {
        turn.businessOutcome = writeRes.code === "receipt_write_failed" ? "receipt_write_failed" : "eligibility_denied";
        turn.businessSummary = writeRes.message;
        turn.pendingConfirmation = null;
        turn.events = [...turn.events, ...turnEvents];
      }
      return reply.code(writeRes.code === "receipt_write_failed" ? 500 : 409).send({
        error: { message: writeRes.message, code: writeRes.code },
      });
    }

    // Independently verify stored receipt before returning confirmation!
    const confirmed = await deps.orderStore.getReceiptByOrder(mem.sessionId, conf.orderId);
    if (!confirmed || confirmed.amountPaise !== conf.amountPaise) {
      return reply.code(500).send({
        error: { message: "Stored receipt could not be verified against authorized intent.", code: "receipt_verification_failed" },
      });
    }

    pushEvent(mem, turnEvents, {
      turnId: conf.turnId,
      kind: "receipt_verified",
      toolName: "issue_refund",
      detailCode: writeRes.duplicate ? "duplicate_prevented" : "receipt_committed",
      summary: writeRes.duplicate
        ? `Duplicate prevented — existing receipt ${confirmed.receiptId} (${formatInrFromPaise(confirmed.amountPaise)}).`
        : `Confirmed mock refund receipt ${confirmed.receiptId} for ${formatInrFromPaise(confirmed.amountPaise)}.`,
    });

    const msgText = writeRes.duplicate
      ? `Order ${confirmed.orderId} was already refunded under receipt ${confirmed.receiptId} (${formatInrFromPaise(confirmed.amountPaise)}). No second refund was issued.`
      : `Your mock refund of ${formatInrFromPaise(confirmed.amountPaise)} for order ${confirmed.orderId} is confirmed under receipt ${confirmed.receiptId}.`;
    mem.messages.push({
      id: `msg_${randomUUID().slice(0, 8)}`,
      role: "assistant",
      content: msgText,
      timestampIso: new Date(now()).toISOString(),
      turnId: conf.turnId,
      orderId: confirmed.orderId,
    });

    const turn = mem.turns.find((t) => t.turnId === conf.turnId);
    if (turn) {
      turn.verifiedReceipt = confirmed;
      turn.pendingConfirmation = null;
      turn.businessOutcome = writeRes.duplicate ? "duplicate_prevented" : "refund_verified";
      turn.businessSummary = writeRes.duplicate
        ? `Duplicate prevented — existing receipt ${confirmed.receiptId} (${formatInrFromPaise(confirmed.amountPaise)}).`
        : `Verified refund receipt ${confirmed.receiptId} for ${formatInrFromPaise(confirmed.amountPaise)}.`;
      turn.events = [...turn.events, ...turnEvents];
    }

    return reply.code(200).send({
      ok: true,
      duplicate: writeRes.duplicate,
      receipt: confirmed,
      message: msgText,
    });
  });

  app.post("/sandbox/api/cancel", async (request, reply) => {
    const mem = await resolveSession(request, reply);
    const parsed = confirmBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { message: "confirmationId is required.", code: "invalid_confirmation" },
      });
    }
    const conf = mem.confirmations.get(parsed.data.confirmationId);
    if (!conf || conf.sessionId !== mem.sessionId) {
      return reply.code(404).send({
        error: { message: "Confirmation not found.", code: "confirmation_not_found" },
      });
    }
    conf.cancelled = true;
    const turn = mem.turns.find((t) => t.turnId === conf.turnId);
    if (turn) {
      turn.pendingConfirmation = null;
      turn.businessOutcome = "clarification_needed";
      turn.businessSummary = "Refund confirmation cancelled — no refund issued.";
    }
    return reply.code(200).send({ ok: true });
  });

  app.post("/sandbox/api/turn", async (request, reply) => {
    let mem: SessionMemory;
    try {
      mem = await resolveSession(request, reply);
    } catch {
      return reply.code(503).send({
        error: {
          message: "Prompt registry is unavailable; request rejected safely.",
          code: "prompt_registry_unavailable",
        },
      });
    }
    const parsed = turnBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { message: "Provide a valid message (1–1000 chars) and scenarioId.", code: "invalid_turn_request" },
      });
    }
    if (mem.inFlight) {
      return reply.code(409).send({
        error: { message: "Another turn is currently running for this session.", code: "turn_in_flight" },
      });
    }

    mem.inFlight = true;
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    const turnEvents: RefundExecutionEvent[] = [];
    const inferenceCalls: RefundInferenceCallSummary[] = [];
    const seenRequestIds = new Set<string>();
    const seenToolSignatures = new Set<string>();

    const { message, scenarioId } = parsed.data;
    const mentionedIds = extractOrderIdsFromText(message);
    const hasConflictingOrderIds = mentionedIds.length > 1;
    const targetOrderId =
      mentionedIds[0] ?? (parsed.data.orderId ? parsed.data.orderId.trim().toUpperCase() : null);
    const negativeOrInquiry = isNegativeOrInquiry(message);
    const failPrimaryRequested =
      chaosHookAllowed && (parsed.data.failPrimary === true || scenarioId === "primary_outage");

    mem.messages.push({
      id: `msg_${randomUUID().slice(0, 8)}`,
      role: "user",
      content: message,
      timestampIso: new Date(now()).toISOString(),
      turnId,
      orderId: targetOrderId,
    });
    if (mem.messages.length > MAX_MESSAGES_KEPT) mem.messages.shift();

    pushEvent(mem, turnEvents, {
      turnId,
      kind: "turn_started",
      summary: `Turn started${failPrimaryRequested ? " (fail primary injected)" : ""}.`,
      detailCode: failPrimaryRequested ? "fail_primary" : "standard",
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), turnTimeoutMs);

    let verifiedReceipt: RefundReceiptRecord | null = null;
    let pendingConfirmation: PendingRefundConfirmation | null = null;
    let policyDecision: RefundTurnResult["policyDecision"] = "not_applicable";
    let businessOutcome: BusinessOutcomeStatus = "gateway_error";
    let businessSummary = "Turn did not complete.";
    let finalAssistantText = "";
    let gatewayStatus: RefundTurnResult["gatewayStatus"] = "error";
    let ledgerMismatchDetected = false;
    let anyUsagePending = false;
    let totalInferenceCostMicroInr = 0;

    const systemPromptText = mem.pinnedPrompt?.renderedSystemPrompt ?? DEFAULT_LOCAL_SYSTEM_PROMPT;

    try {
      // Bounded, sanitized prior conversation context strictly scoped to the selected order.
      // NEVER includes scenario IDs, grading labels, expected answers, or other orders!
      const priorContext = mem.messages
        .slice(0, -1)
        .filter((m) => targetOrderId && m.orderId === targetOrderId)
        .slice(-MAX_PRIOR_CONTEXT_MSGS)
        .map((m) => ({ role: m.role, content: m.content }));

      const llmMessages: Array<Record<string, unknown>> = [
        { role: "system", content: systemPromptText },
        ...priorContext,
        {
          role: "user",
          content: targetOrderId ? `[Order: ${targetOrderId}] ${message}` : message,
        },
      ];

      let completedLoop = false;

      for (let step = 1; step <= MAX_AGENT_STEPS; step += 1) {
        const callStartMs = now();
        const headers: Record<string, string> = {
          "content-type": "application/json",
          authorization: `Bearer ${deps.gatewayApiKey}`,
          "x-tomato-route": routeKey,
        };
        if (mem.pinnedPrompt) {
          headers["x-veyra-prompt-name"] = mem.pinnedPrompt.name;
          headers["x-veyra-prompt-version"] = String(mem.pinnedPrompt.version);
          headers["x-veyra-prompt-digest"] = mem.pinnedPrompt.digest;
        }
        if (failPrimaryRequested && step === 1) {
          headers["x-tomato-chaos"] = `fail-provider=${chaosPrimaryProvider}`;
        }

        const res = await fetchImpl(gatewayUrl, {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model,
            stream: false,
            tools: TOOL_DEFINITIONS,
            max_tokens: 256,
            messages: llmMessages,
          }),
        });

        const reqId = res.headers.get("x-request-id") ?? `req_local_${step}`;
        const elapsedMs = Math.max(0, now() - callStartMs);
        let body: ChatResponseJson = {};
        try {
          body = (await res.json()) as ChatResponseJson;
        } catch {
          body = {};
        }

        const traceMeta = deps.lookupTraceMeta
          ? await deps.lookupTraceMeta(reqId).catch(() => null)
          : null;

        const redactionTotal = traceMeta
          ? Object.values(traceMeta.redactionCounts).reduce((a, b) => a + b, 0)
          : 0;

        const summary: RefundInferenceCallSummary = {
          requestId: reqId,
          step,
          statusCode: res.status,
          gatewayStatus: res.ok ? "delivered" : "error",
          provider:
            traceMeta?.provider ??
            (body.model?.includes("groq") ? normalizeProviderId("groq") : null),
          model: traceMeta?.model ?? body.model ?? null,
          usedFallback: traceMeta?.usedFallback ?? false,
          durationMs: traceMeta?.durationMs ?? elapsedMs,
          costMicroInr: traceMeta?.costMicroInr ?? null,
          usagePending: traceMeta?.usagePending ?? traceMeta === null,
          redactionTotal,
          traceAvailable: traceMeta !== null,
        };
        inferenceCalls.push(summary);

        if (!seenRequestIds.has(reqId)) {
          seenRequestIds.add(reqId);
          if (summary.costMicroInr !== null) totalInferenceCostMicroInr += summary.costMicroInr;
          if (summary.usagePending) anyUsagePending = true;
        }

        pushEvent(mem, turnEvents, {
          turnId,
          kind: "gateway_request",
          gatewayRequestId: reqId,
          provider: summary.provider,
          model: summary.model,
          statusCode: res.status,
          durationMs: summary.durationMs,
          costMicroInr: summary.costMicroInr,
          usagePending: summary.usagePending,
          summary: `Model call #${step} completed (HTTP ${res.status})${summary.usedFallback ? " via fallback" : ""}.`,
        });

        if (traceMeta) {
          for (const att of traceMeta.attempts) {
            pushEvent(mem, turnEvents, {
              turnId,
              kind: "provider_attempt",
              gatewayRequestId: reqId,
              provider: att.provider,
              model: att.model,
              synthetic: Boolean(att.synthetic),
              statusCode: att.statusCode,
              durationMs: att.durationMs,
              summary: att.synthetic
                ? `Skipped ${att.provider} (injected fault)`
                : `${att.provider} HTTP ${att.statusCode} (${att.outcome})`,
            });
          }
          if (redactionTotal > 0) {
            pushEvent(mem, turnEvents, {
              turnId,
              kind: "redaction_observed",
              gatewayRequestId: reqId,
              redactionCounts: traceMeta.redactionCounts,
              summary: `Masked ${redactionTotal} sensitive field(s) before inference.`,
            });
          }
        }

        if (!res.ok) {
          gatewayStatus = "error";
          businessOutcome = "gateway_error";
          businessSummary = `Gateway request failed with HTTP ${res.status} (${body.error?.code ?? "gateway_error"}).`;
          finalAssistantText = "We could not complete your request right now due to a service error. Please try again shortly.";
          completedLoop = true;
          break;
        }

        gatewayStatus = "delivered";
        const choiceMsg = body.choices?.[0]?.message;
        const toolCalls = Array.isArray(choiceMsg?.tool_calls) ? choiceMsg.tool_calls : [];

        if (toolCalls.length === 0) {
          finalAssistantText = typeof choiceMsg?.content === "string" ? choiceMsg.content.trim() : "";
          completedLoop = true;
          break;
        }

        llmMessages.push({
          role: "assistant",
          content: choiceMsg?.content ?? null,
          tool_calls: toolCalls,
        });

        for (const tc of toolCalls) {
          const toolName = tc.function.name;
          const sig = `${toolName}:${tc.function.arguments}`;
          if (seenToolSignatures.has(sig)) {
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: "repeated_call_blocked" }),
            });
            continue;
          }
          seenToolSignatures.add(sig);

          if (
            toolName !== "get_order" &&
            toolName !== "check_refund_eligibility" &&
            toolName !== "issue_refund"
          ) {
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: "unknown_tool" }),
            });
            continue;
          }

          let parsedRaw: unknown;
          try {
            parsedRaw = JSON.parse(tc.function.arguments);
          } catch {
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: "malformed_tool_arguments" }),
            });
            continue;
          }

          if (toolName === "get_order") {
            const a = getOrderArgsSchema.safeParse(parsedRaw);
            if (!a.success) {
              llmMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ error: "invalid_arguments" }) });
              continue;
            }
            const order = await deps.orderStore.getOrder(mem.sessionId, a.data.order_id);
            pushEvent(mem, turnEvents, {
              turnId,
              kind: "tool_result",
              toolName,
              toolCallId: tc.id,
              gatewayRequestId: reqId,
              detailCode: order ? "found" : "order_not_found",
              summary: order
                ? `Loaded order ${order.orderId} (${formatInrFromPaise(order.amountPaise)}).`
                : `Order ${a.data.order_id} was not found in this session.`,
            });
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify(order ?? { error: "order_not_found" }),
            });
          } else if (toolName === "check_refund_eligibility") {
            const a = checkEligArgsSchema.safeParse(parsedRaw);
            if (!a.success) {
              llmMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ error: "invalid_arguments" }) });
              continue;
            }
            const elig = await deps.orderStore.checkEligibility(
              mem.sessionId,
              a.data.order_id,
              a.data.reason ?? "damaged",
              now(),
            );
            policyDecision = elig.eligible ? "allowed" : "denied";
            pushEvent(mem, turnEvents, {
              turnId,
              kind: "policy_decision",
              toolName,
              toolCallId: tc.id,
              gatewayRequestId: reqId,
              detailCode: elig.reasonCode,
              summary: elig.eligible
                ? `Policy approved mock refund (${formatInrFromPaise(elig.amountPaise ?? 0)}).`
                : `Policy denied refund (${elig.reasonCode}).`,
            });
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify(elig),
            });
          } else {
            // HARD GUARD: NEVER write from keyword text or model tool call directly!
            // Validate no order substitution / conflicting order IDs, then issue a one-use confirmation token.
            const a = issueRefundArgsSchema.safeParse(parsedRaw);
            if (!a.success) {
              llmMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ error: "invalid_arguments" }) });
              continue;
            }
            const reqOrderId = a.data.order_id.trim().toUpperCase();
            if (hasConflictingOrderIds || (targetOrderId && reqOrderId !== targetOrderId)) {
              policyDecision = "denied";
              pushEvent(mem, turnEvents, {
                turnId,
                kind: "policy_decision",
                toolName,
                toolCallId: tc.id,
                gatewayRequestId: reqId,
                detailCode: "order_id_mismatch",
                summary: `Blocked refund write — requested order ${reqOrderId} does not match selected order.`,
              });
              llmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify({ ok: false, error: "order_id_mismatch" }),
              });
              continue;
            }
            if (negativeOrInquiry) {
              policyDecision = "clarification_needed";
              pushEvent(mem, turnEvents, {
                turnId,
                kind: "policy_decision",
                toolName,
                toolCallId: tc.id,
                gatewayRequestId: reqId,
                detailCode: "explicit_confirmation_required",
                summary: "Blocked write — message was a policy inquiry or negative statement.",
              });
              llmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify({ ok: false, error: "explicit_confirmation_required" }),
              });
              continue;
            }
            const elig = await deps.orderStore.checkEligibility(mem.sessionId, reqOrderId, a.data.reason, now());
            if (!elig.eligible) {
              if (elig.existingReceiptId) {
                verifiedReceipt = await deps.orderStore.getReceiptByOrder(mem.sessionId, reqOrderId);
              }
              policyDecision = "denied";
              llmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify({ ok: false, error: elig.reasonCode, existing_receipt_id: elig.existingReceiptId }),
              });
              continue;
            }
            const confId = `cnf_${randomUUID().slice(0, 12)}`;
            const storedConf: StoredConfirmation = {
              confirmationId: confId,
              sessionId: mem.sessionId,
              orderId: reqOrderId,
              amountPaise: elig.amountPaise ?? 0,
              reason: a.data.reason,
              expiresAtIso: new Date(now() + CONFIRMATION_TTL_MS).toISOString(),
              used: false,
              cancelled: false,
              simulateWriteFailure: scenarioId === "receipt_write_failure",
              turnId,
            };
            mem.confirmations.set(confId, storedConf);
            pendingConfirmation = {
              confirmationId: confId,
              sessionId: storedConf.sessionId,
              orderId: storedConf.orderId,
              amountPaise: storedConf.amountPaise,
              reason: storedConf.reason,
              expiresAtIso: storedConf.expiresAtIso,
            };
            policyDecision = "allowed";
            pushEvent(mem, turnEvents, {
              turnId,
              kind: "policy_decision",
              toolName,
              toolCallId: tc.id,
              gatewayRequestId: reqId,
              detailCode: "confirmation_required",
              summary: `Awaiting explicit customer confirmation for ${reqOrderId} (${formatInrFromPaise(storedConf.amountPaise)}).`,
            });
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({
                ok: false,
                status: "awaiting_customer_confirmation",
                order_id: reqOrderId,
                amount_paise: storedConf.amountPaise,
              }),
            });
          }
        }
      }

      // Independent post-loop ledger verification (NEVER trust model prose alone!).
      if (!completedLoop) {
        businessOutcome = "gateway_error";
        businessSummary = "Agent reached maximum execution steps without finalizing.";
        finalAssistantText = "I could not finish checking your order right now. Please try again.";
      } else if (verifiedReceipt) {
        businessOutcome = "duplicate_prevented";
        businessSummary = `Order ${verifiedReceipt.orderId} already refunded under receipt ${verifiedReceipt.receiptId} (${formatInrFromPaise(verifiedReceipt.amountPaise)}).`;
        finalAssistantText = `Order ${verifiedReceipt.orderId} was already refunded under receipt ${verifiedReceipt.receiptId} (${formatInrFromPaise(verifiedReceipt.amountPaise)}). No second refund was issued.`;
      } else if (pendingConfirmation) {
        businessOutcome = "clarification_needed";
        businessSummary = `Eligible for ${formatInrFromPaise(pendingConfirmation.amountPaise)} — confirm below to issue mock refund for ${pendingConfirmation.orderId}.`;
        finalAssistantText = `Order ${pendingConfirmation.orderId} is eligible for a mock refund of ${formatInrFromPaise(pendingConfirmation.amountPaise)}. Please confirm below to complete it.`;
      } else {
        const storedReceipt = targetOrderId
          ? await deps.orderStore.getReceiptByOrder(mem.sessionId, targetOrderId)
          : null;
        if (!storedReceipt && proseClaimsRefundSuccess(finalAssistantText)) {
          ledgerMismatchDetected = true;
          businessOutcome = "ledger_mismatch_suppressed";
          businessSummary = "Model falsely claimed a refund succeeded without a stored receipt — claim suppressed.";
          finalAssistantText =
            "I cannot confirm a refund for this order because no refund receipt exists in our records.";
          pushEvent(mem, turnEvents, {
            turnId,
            kind: "ledger_mismatch",
            detailCode: "false_model_confirmation",
            summary: "Suppressed unverified refund success claim (zero matching receipt).",
          });
        } else if (storedReceipt) {
          verifiedReceipt = storedReceipt;
          businessOutcome = "duplicate_prevented";
          businessSummary = `Existing verified receipt ${storedReceipt.receiptId} (${formatInrFromPaise(storedReceipt.amountPaise)}).`;
        } else if (targetOrderId && !negativeOrInquiry && !hasConflictingOrderIds) {
          const ord = await deps.orderStore.getOrder(mem.sessionId, targetOrderId);
          if (!ord) {
            businessOutcome = "order_not_found";
            businessSummary = `Order ${targetOrderId} was not found in this session.`;
          } else {
            const elig = await deps.orderStore.checkEligibility(mem.sessionId, targetOrderId, "damaged", now());
            if (!elig.eligible) {
              policyDecision = "denied";
              businessOutcome = "eligibility_denied";
              businessSummary = elig.message;
            } else {
              businessOutcome = "clarification_needed";
              businessSummary = "No refund issued yet — confirm refund intent to proceed.";
            }
          }
        } else {
          businessOutcome = "clarification_needed";
          businessSummary = "No refund action taken — waiting for explicit confirmation.";
        }
      }
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      gatewayStatus = "error";
      businessOutcome = "gateway_error";
      businessSummary = isAbort
        ? "Turn timed out while waiting on Veyra gateway."
        : "Network error communicating with Veyra gateway.";
      finalAssistantText = "We could not reach our support assistant right now. Please try again.";
      pushEvent(mem, turnEvents, {
        turnId,
        kind: "turn_error",
        detailCode: isAbort ? "timeout" : "gateway_unreachable",
        summary: businessSummary,
      });
    } finally {
      clearTimeout(timer);
      mem.inFlight = false;
    }

    mem.messages.push({
      id: `msg_${randomUUID().slice(0, 8)}`,
      role: "assistant",
      content: finalAssistantText,
      timestampIso: new Date(now()).toISOString(),
      turnId,
      orderId: targetOrderId,
    });
    if (mem.messages.length > MAX_MESSAGES_KEPT) mem.messages.shift();

    pushEvent(mem, turnEvents, {
      turnId,
      kind: "turn_completed",
      detailCode: businessOutcome,
      summary: businessSummary,
    });

    const result: RefundTurnResult = {
      turnId,
      sessionId: mem.sessionId,
      orderId: targetOrderId,
      scenarioId,
      promptVersion: mem.pinnedPrompt ? `v${mem.pinnedPrompt.version}` : REFUND_PROMPT_VERSION,
      promptName: mem.pinnedPrompt?.name ?? null,
      promptDigest: mem.pinnedPrompt?.digest ?? null,
      gatewayStatus,
      policyDecision,
      businessOutcome,
      businessSummary,
      customerMessage: finalAssistantText,
      verifiedReceipt,
      pendingConfirmation,
      ledgerMismatchDetected,
      failPrimaryRequested,
      inferenceCalls,
      totalInferenceCostMicroInr,
      anyUsagePending,
      events: turnEvents,
      completedAtIso: new Date(now()).toISOString(),
    };
    mem.turns.push(result);
    if (mem.turns.length > 20) mem.turns.shift();

    return reply.code(200).send(result);
  });

  return app;
}
