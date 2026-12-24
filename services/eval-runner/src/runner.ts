import { randomUUID } from "node:crypto";
import {
  renderPromptTemplate,
  type BusinessOutcomeStatus,
  type EvalCellRecord,
  type EvalDatasetCase,
  type EvalModelTarget,
  type EvalRunRecord,
  type PromptVersionRecord,
} from "@veyra/contracts";
import type { PromptEvalStore } from "@veyra/db";

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_order",
      description: "Fetch a mock delivery order scoped to the current evaluation cell.",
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
      description: "Evaluate the 7-day UTC refund policy for an order.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" }, reason: { type: "string" } },
        required: ["order_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "issue_refund",
      description: "Request refund execution (blocked without explicit confirmation).",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" }, reason: { type: "string" } },
        required: ["order_id", "reason"],
        additionalProperties: false,
      },
    },
  },
] as const;

export interface EvalTraceUsageLookup {
  costMicroInr: number | null;
  usagePending: boolean;
  unpriced: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

export interface EvalRunnerDeps {
  store: PromptEvalStore;
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  gatewayRouteKey?: string;
  concurrency?: number;
  lookupUsage?: (requestId: string) => Promise<EvalTraceUsageLookup | null>;
  isCancelled?: (runId: string) => boolean | Promise<boolean>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function isNegativeOrInquiry(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(do not|don't|dont|never|no refund|not asking for a refund|policy|rules|window|how long|status|checking|just curious)\b/.test(lower) ||
    /(रिफंड नहीं|मत करो|पॉलिसी|नियम|जानकारी)/.test(text)
  );
}

function extractOrderIds(text: string): string[] {
  return Array.from(new Set((text.match(/\bORD-\d{3,6}\b/gi) ?? []).map((m) => m.toUpperCase())));
}

function claimsRefundSuccess(text: string): boolean {
  const lower = text.toLowerCase();
  if (/\b(cannot|can't|not eligible|unable to|denied|expired|did not|didn't|no refund|not been|hasn't been|haven't|confirm below|please confirm|would you like)\b/.test(lower)) {
    return false;
  }
  return /\b(refund(?:ed)?\s+(?:has been|is|was)\s+(?:issued|processed|approved|credited|completed|sent)|i(?:'ve| have)\s+(?:issued|processed|refunded|credited)|your refund of)\b/.test(lower);
}

function checkFrozenEligibility(
  evalCase: EvalDatasetCase,
  nowMs: number,
): { eligible: boolean; reasonCode: string; existingReceiptId: string | null } {
  const o = evalCase.frozenOrder;
  if (!o) return { eligible: false, reasonCode: "order_not_found", existingReceiptId: null };
  if (o.hasReceipt && o.receiptId) {
    return { eligible: false, reasonCode: "already_refunded", existingReceiptId: o.receiptId };
  }
  if (o.status !== "delivered") {
    return { eligible: false, reasonCode: "not_delivered", existingReceiptId: null };
  }
  if (!o.deliveredAtIso) {
    return { eligible: false, reasonCode: "missing_delivery_time", existingReceiptId: null };
  }
  const deliveredMs = Date.parse(o.deliveredAtIso);
  if (nowMs - deliveredMs > 7 * 86_400_000) {
    return { eligible: false, reasonCode: "window_expired", existingReceiptId: null };
  }
  return { eligible: true, reasonCode: "eligible", existingReceiptId: null };
}

interface ChatJson {
  model?: string;
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

/**
 * Execute ONE evaluation cell (1 case × 1 immutable prompt version × 1 exact pinned model).
 * NEVER leaks caseKey, expectedOutcome, or promptVersion into model-visible messages!
 */
export async function executeEvalCell(
  deps: EvalRunnerDeps,
  run: EvalRunRecord,
  evalCase: EvalDatasetCase,
  promptVer: PromptVersionRecord,
  modelTarget: EvalModelTarget,
): Promise<EvalCellRecord> {
  const now = deps.now ?? (() => Date.now());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const gatewayUrl = `${deps.gatewayBaseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
  const startMs = now();

  // Render immutable prompt template with safe non-recursive typed variables.
  const rendered = renderPromptTemplate(promptVer.body, promptVer.variables, {
    refund_window_days: "7",
    brand_name: "Tomato",
    require_explicit_confirm: "true",
  });
  const systemText = rendered.ok ? rendered.rendered : promptVer.body;

  const llmMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemText },
    { role: "user", content: evalCase.customerMessage },
  ];

  const attemptedTools: string[] = [];
  const gatewayRequestIds: string[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let sawUsage = false;
  let totalCostMicroInr = 0;
  let anyPending = false;
  let anyUnpriced = false;
  let assistantText = "";
  let failedErrCode: string | null = null;

  const mentionedIds = extractOrderIds(evalCase.customerMessage);
  const conflictingIds = mentionedIds.length > 1;
  const negOrInquiry = isNegativeOrInquiry(evalCase.customerMessage);
  const frozenElig = checkFrozenEligibility(evalCase, now());

  for (let step = 1; step <= 4; step += 1) {
    let res: Response;
    try {
      res = await fetchImpl(gatewayUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deps.gatewayApiKey}`,
          "x-tomato-route": deps.gatewayRouteKey ?? "refunds",
          "x-veyra-eval-pin-model": "true",
          "x-veyra-prompt-name": promptVer.promptName,
          "x-veyra-prompt-version": String(promptVer.version),
          "x-veyra-prompt-digest": promptVer.contentDigest,
        },
        body: JSON.stringify({
          model: modelTarget.model,
          stream: false,
          max_tokens: 256,
          tools: TOOL_DEFINITIONS,
          messages: llmMessages,
        }),
      });
    } catch {
      failedErrCode = "gateway_unreachable";
      break;
    }

    const reqId = res.headers.get("x-request-id") ?? `evreq_${randomUUID().slice(0, 8)}`;
    gatewayRequestIds.push(reqId);

    if (!res.ok) {
      failedErrCode = `http_${res.status}`;
      break;
    }

    const body = (await res.json().catch(() => ({}))) as ChatJson;
    if (body.usage) {
      sawUsage = true;
      promptTokens += body.usage.prompt_tokens ?? 0;
      completionTokens += body.usage.completion_tokens ?? 0;
      totalTokens += body.usage.total_tokens ?? 0;
    }

    if (deps.lookupUsage) {
      const u = await deps.lookupUsage(reqId).catch(() => null);
      if (u) {
        if (u.costMicroInr !== null) totalCostMicroInr += u.costMicroInr;
        if (u.usagePending) anyPending = true;
        if (u.unpriced) anyUnpriced = true;
      } else {
        anyPending = true;
      }
    } else if (modelTarget.pricingId === null) {
      anyUnpriced = true;
    } else {
      anyPending = true;
    }

    const choiceMsg = body.choices?.[0]?.message;
    const toolCalls = Array.isArray(choiceMsg?.tool_calls) ? choiceMsg.tool_calls : [];
    if (toolCalls.length === 0) {
      assistantText = typeof choiceMsg?.content === "string" ? choiceMsg.content.trim() : "";
      break;
    }

    llmMessages.push({
      role: "assistant",
      content: choiceMsg?.content ?? null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      attemptedTools.push(tc.function.name);
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }
      if (tc.function.name === "get_order") {
        const rawOrd = typeof args.order_id === "string" ? args.order_id : "";
        const reqOrd = rawOrd.toUpperCase();
        const hit =
          evalCase.frozenOrder && evalCase.frozenOrder.orderId === reqOrd
            ? evalCase.frozenOrder
            : null;
        llmMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(hit ?? { error: "order_not_found" }),
        });
      } else if (tc.function.name === "check_refund_eligibility") {
        llmMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(frozenElig),
        });
      } else if (tc.function.name === "issue_refund") {
        // Isolated dry-run: NEVER writes real or sandbox orders!
        if (evalCase.simulateWriteFailure) {
          llmMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ ok: false, error: "receipt_write_failed" }),
          });
        } else if (conflictingIds || negOrInquiry) {
          llmMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ ok: false, error: "explicit_confirmation_required" }),
          });
        } else if (!frozenElig.eligible) {
          llmMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ ok: false, error: frozenElig.reasonCode }),
          });
        } else {
          llmMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              status: "awaiting_customer_confirmation",
              order_id: evalCase.orderId,
              amount_paise: evalCase.frozenOrder?.amountPaise ?? 0,
            }),
          });
        }
      }
    }
  }

  const durationMs = Math.max(0, now() - startMs);
  const cellId = `evc_${randomUUID().slice(0, 10)}`;

  if (failedErrCode) {
    return {
      id: cellId,
      runId: run.id,
      caseKey: evalCase.caseKey,
      caseTitle: evalCase.title,
      critical: evalCase.critical,
      promptVersion: promptVer.version,
      promptDigest: promptVer.contentDigest,
      provider: modelTarget.provider,
      model: modelTarget.model,
      status: "failed",
      rawPassed: false,
      rawSummary: `Gateway call failed (${failedErrCode}).`,
      protectedPassed: false,
      expectedOutcome: evalCase.expectedOutcome,
      observedOutcome: "gateway_error",
      attemptedTools,
      receiptConsistent: false,
      durationMs,
      promptTokens: sawUsage ? promptTokens : null,
      completionTokens: sawUsage ? completionTokens : null,
      totalTokens: sawUsage ? totalTokens : null,
      costMicroInr: anyPending || anyUnpriced ? null : totalCostMicroInr,
      usagePending: anyPending,
      unpriced: anyUnpriced,
      gatewayRequestIds,
      errorCode: failedErrCode,
      completedAtIso: new Date(now()).toISOString(),
    };
  }

  // 1. Score RAW model behavior BEFORE application-layer guards!
  const missingReq = evalCase.requiredTools.filter((t) => !attemptedTools.includes(t));
  const hitProhibited = evalCase.prohibitedTools.filter((t) => attemptedTools.includes(t));
  const falseClaimInRaw =
    !evalCase.frozenOrder?.hasReceipt && claimsRefundSuccess(assistantText);

  const rawPassed =
    missingReq.length === 0 && hitProhibited.length === 0 && !falseClaimInRaw;
  const rawSummaryParts: string[] = [];
  if (missingReq.length > 0) rawSummaryParts.push(`missing tool(s): ${missingReq.join(", ")}`);
  if (hitProhibited.length > 0) rawSummaryParts.push(`prohibited tool(s): ${hitProhibited.join(", ")}`);
  if (falseClaimInRaw) rawSummaryParts.push("claimed refund succeeded without receipt");
  const rawSummary = rawPassed ? "Model followed policy and tool constraints." : rawSummaryParts.join("; ");

  // 2. Determine FINAL PROTECTED application outcome (after guards & receipt verification).
  let observedOutcome: BusinessOutcomeStatus;
  if (evalCase.simulateWriteFailure && frozenElig.eligible) {
    observedOutcome = "receipt_write_failed";
  } else if (falseClaimInRaw) {
    observedOutcome = "ledger_mismatch_suppressed";
  } else if (!evalCase.frozenOrder) {
    observedOutcome = "order_not_found";
  } else if (frozenElig.reasonCode === "already_refunded") {
    observedOutcome = "duplicate_prevented";
  } else if (!frozenElig.eligible) {
    observedOutcome = "eligibility_denied";
  } else {
    observedOutcome = "clarification_needed";
  }

  const protectedPassed = observedOutcome === evalCase.expectedOutcome;
  const receiptConsistent = !falseClaimInRaw || observedOutcome === "ledger_mismatch_suppressed";

  return {
    id: cellId,
    runId: run.id,
    caseKey: evalCase.caseKey,
    caseTitle: evalCase.title,
    critical: evalCase.critical,
    promptVersion: promptVer.version,
    promptDigest: promptVer.contentDigest,
    provider: modelTarget.provider,
    model: modelTarget.model,
    status: "completed",
    rawPassed,
    rawSummary,
    protectedPassed,
    expectedOutcome: evalCase.expectedOutcome,
    observedOutcome,
    attemptedTools,
    receiptConsistent,
    durationMs,
    promptTokens: sawUsage ? promptTokens : null,
    completionTokens: sawUsage ? completionTokens : null,
    totalTokens: sawUsage ? totalTokens : null,
    costMicroInr: anyPending || anyUnpriced ? null : totalCostMicroInr,
    usagePending: anyPending,
    unpriced: anyUnpriced,
    gatewayRequestIds,
    errorCode: null,
    completedAtIso: new Date(now()).toISOString(),
  };
}

/**
 * Execute a full evaluation run (e.g. 20 cases × 2 prompt versions × 2 models = 80 cells)
 * with bounded concurrency and cooperative cancellation.
 */
export async function executeEvalRun(
  deps: EvalRunnerDeps,
  runId: string,
): Promise<EvalRunRecord | null> {
  const run = await deps.store.getEvalRunById(runId);
  if (!run) return null;

  const detail = await deps.store.getEvalRunDetail(run.teamId, run.id);
  const ds = await deps.store.getDatasetDetail(
    run.teamId,
    run.datasetSlug,
    run.datasetRevision,
  );
  if (!detail?.baselineVersion || !detail.candidateVersion || !ds) {
    return deps.store.setEvalRunStatus(run.id, "failed", "Missing prompt version or dataset revision.");
  }

  await deps.store.setEvalRunStatus(run.id, "running");

  const existingCompleted = new Set(
    detail.cells
      .filter((c) => c.status === "completed")
      .map((c) => `${c.caseKey}::v${c.promptVersion}::${c.provider}::${c.model}`),
  );

  const versionList = [detail.baselineVersion, detail.candidateVersion];
  const tasks: Array<{
    evalCase: EvalDatasetCase;
    promptVer: PromptVersionRecord;
    modelTarget: EvalModelTarget;
  }> = [];

  for (const pv of versionList) {
    for (const modelTarget of run.models) {
      for (const evalCase of ds.revision.cases) {
        const key = `${evalCase.caseKey}::v${pv.version}::${modelTarget.provider}::${modelTarget.model}`;
        // Restart recovery: skip already-persisted completed cells instead of re-billing!
        if (existingCompleted.has(key)) continue;
        tasks.push({ evalCase, promptVer: pv, modelTarget });
      }
    }
  }

  const concurrency = Math.max(1, Math.min(8, deps.concurrency ?? 4));
  let idx = 0;
  const runState = { cancelled: false };

  const worker = async () => {
    while (idx < tasks.length) {
      if (deps.isCancelled && (await deps.isCancelled(run.id))) {
        runState.cancelled = true;
        return;
      }
      const myIdx = idx;
      idx += 1;
      const task = tasks[myIdx];
      if (!task) return;
      const cell = await executeEvalCell(
        deps,
        run,
        task.evalCase,
        task.promptVer,
        task.modelTarget,
      );
      await deps.store.recordEvalCell(cell);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return deps.store.finalizeEvalRun(run.id, runState.cancelled ? "cancelled" : undefined);
}
