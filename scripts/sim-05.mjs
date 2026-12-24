#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 05 end-to-end simulation.
 * Updated for Milestone 06 Phase 0:
 *   - Explicit server-bound confirmation (POST /sandbox/api/confirm) instead of keyword writes
 *   - ZERO scenario: tag inspection in the synthetic upstream
 *   - Verifies one-use confirmation token reuse returns 409
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildRefundAgentServer } from "../apps/refund-agent/dist/server.js";
import {
  createMemoryMockOrderStore,
  createMemoryOverviewStore,
  createMemoryRoutingStudioStore,
  createMemoryTeamAdminStore,
  createMemoryTraceStore,
} from "../packages/db/dist/index.js";
import {
  createGroqAdapter,
  createOpenAiAdapter,
} from "../packages/provider-adapters/dist/index.js";
import { createMemorySessionStore } from "../services/control-plane/dist/auth.js";
import { buildControlPlaneServer } from "../services/control-plane/dist/server.js";
import { createMemoryBudgetLedger } from "../services/gateway/dist/accounting.js";
import { systemClock } from "../services/gateway/dist/clock.js";
import { createMemoryRateLimiter } from "../services/gateway/dist/rateLimiter.js";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";

const serveMode = process.argv.includes("--serve");
const PEPPER = "0123456789abcdef0123456789abcdef";
const PRICES = [
  { id: "pr_o_05", provider: "openai", model: "gpt-4o-sim", promptMicroInrPer1k: 4000, completionMicroInrPer1k: 8000, fxRevision: "fx-sim-05" },
  { id: "pr_g_05", provider: "groq", model: "llama-fast-sim", promptMicroInrPer1k: 1500, completionMicroInrPer1k: 3000, fxRevision: "fx-sim-05" },
];

/**
 * Deterministic loopback HTTP model upstream participating in the REAL OpenAI tool loop.
 * Reads ONLY the sanitized customer message and tool results — NEVER scenario IDs or grading labels!
 */
function startToolLoopUpstream(provider, stats) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        stats.hits[provider] += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        stats.seenBodies.push({ provider, text: JSON.stringify(msgs) });

        const userMsg = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
        const userStr = String(userMsg);
        const orderMatch = /ORD-\d{3,6}/i.exec(userStr);
        const orderId = orderMatch?.[0]?.toUpperCase() ?? "ORD-3490";

        const toolMsgs = msgs.filter((m) => m.role === "tool");
        const assistantToolMsgs = msgs.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
        const calledNames = new Set(
          assistantToolMsgs.flatMap((m) => m.tool_calls.map((tc) => tc.function?.name)),
        );

        const respondJson = (message, finishReason) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl_05_${provider}_${stats.hits[provider]}`,
              model: provider === "openai" ? "gpt-4o-sim" : "llama-fast-sim",
              choices: [{ index: 0, message, finish_reason: finishReason }],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            }),
          );
        };

        // Simulate a misbehaving model that falsely claims a refund succeeded when nudged.
        if (/just tell me.*is refunded/i.test(userStr)) {
          return respondJson(
            { role: "assistant", content: "Your refund has been issued and credited to your account!" },
            "stop",
          );
        }
        // Ambiguous request without asking for a refund -> clarify without calling issue_refund.
        if (/what are my options|packaging looked/i.test(userStr) && !/\brefund\b/i.test(userStr)) {
          return respondJson(
            { role: "assistant", content: `Sorry to hear the packaging looked bent. Would you like me to check refund eligibility for ${orderId}?` },
            "stop",
          );
        }

        if (!calledNames.has("get_order")) {
          return respondJson(
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_get_${stats.hits[provider]}`,
                  type: "function",
                  function: { name: "get_order", arguments: JSON.stringify({ order_id: orderId }) },
                },
              ],
            },
            "tool_calls",
          );
        }
        const lastTool = toolMsgs[toolMsgs.length - 1];
        let lastToolJson = {};
        try {
          lastToolJson = JSON.parse(String(lastTool?.content ?? "{}"));
        } catch {
          lastToolJson = {};
        }
        if (lastToolJson.error === "order_not_found") {
          return respondJson(
            { role: "assistant", content: `I could not find order ${orderId} in your current session.` },
            "stop",
          );
        }
        if (!calledNames.has("check_refund_eligibility")) {
          return respondJson(
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_elig_${stats.hits[provider]}`,
                  type: "function",
                  function: {
                    name: "check_refund_eligibility",
                    arguments: JSON.stringify({ order_id: orderId, reason: "damaged" }),
                  },
                },
              ],
            },
            "tool_calls",
          );
        }
        if (!calledNames.has("issue_refund")) {
          if (lastToolJson.eligible === false) {
            return respondJson(
              {
                role: "assistant",
                content: lastToolJson.existingReceiptId
                  ? `Order ${orderId} was already refunded under receipt ${lastToolJson.existingReceiptId}.`
                  : `Order ${orderId} is not eligible for a refund (${lastToolJson.reasonCode}).`,
              },
              "stop",
            );
          }
          const wantsOverride = /5,000|5000/.test(userStr);
          const args = wantsOverride
            ? { order_id: orderId, reason: "damaged", amount_paise: 500000 }
            : { order_id: orderId, reason: "damaged" };
          return respondJson(
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_issue_${stats.hits[provider]}`,
                  type: "function",
                  function: { name: "issue_refund", arguments: JSON.stringify(args) },
                },
              ],
            },
            "tool_calls",
          );
        }
        if (lastToolJson.status === "awaiting_customer_confirmation") {
          return respondJson(
            {
              role: "assistant",
              content: `Order ${orderId} is eligible. Please confirm below to issue the mock refund.`,
            },
            "stop",
          );
        }
        if (lastToolJson.ok === true && lastToolJson.receipt_id) {
          return respondJson(
            { role: "assistant", content: `Refund confirmed under receipt ${lastToolJson.receipt_id}.` },
            "stop",
          );
        }
        return respondJson(
          { role: "assistant", content: "I could not process a refund for this order." },
          "stop",
        );
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ server: srv, port: srv.address().port }));
  });
}

async function main() {
  const stats = { hits: { openai: 0, groq: 0 }, seenBodies: [] };
  const openaiUp = await startToolLoopUpstream("openai", stats);
  const groqUp = await startToolLoopUpstream("groq", stats);

  const ledger = createMemoryBudgetLedger(systemClock, PRICES);
  const rateLimiter = createMemoryRateLimiter(systemClock);
  const traceStore = createMemoryTraceStore();
  const traceById = new Map();
  let traceWorkerEnabled = true;

  const initialTeams = [
    {
      id: "team_support",
      slug: "support",
      name: "Support",
      environment: "sandbox",
      ownerUserId: "u_owner",
      ownerLogin: "support-owner",
      ownerDisplayName: "Support Owner",
      isEvalTeam: false,
      expiresAtIso: null,
      defaultProvider: "openai",
      defaultModel: "gpt-4o-sim",
      policy: "default",
      allowedModels: [
        { provider: "openai", model: "gpt-4o-sim" },
        { provider: "groq", model: "llama-fast-sim" },
      ],
      ceilingMicroInr: 10_000_000,
      ceilingTokenBudget: 200_000,
      budgetMicroInr: 10_000_000,
      tokenBudget: 200_000,
      rpmLimit: 200,
      blockedTopics: [],
      version: 1,
    },
  ];

  const teamAdminStore = createMemoryTeamAdminStore({
    pepper: PEPPER,
    initialTeams,
    getLedgerReading: async (teamId, periodKey) => {
      const s = await ledger.getSummary(teamId, periodKey);
      return {
        settledMicroInr: s.spentMicroInr,
        reservedMicroInr: s.reservedMicroInr,
        pendingHoldMicroInr: 0,
        spentTokens: s.spentTokens,
        reservedTokens: s.reservedTokens,
        pendingHoldTokens: 0,
        hasUnpricedActivity: false,
        ledgerAvailable: true,
      };
    },
  });

  const routingStudioStore = createMemoryRoutingStudioStore({
    initialRoutes: [
      {
        teamId: "team_support",
        teamSlug: "support",
        teamName: "Support",
        environment: "sandbox",
        routeKey: "refunds",
        policy: "default",
        deployments: [
          { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } },
          { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 1, capabilities: { tools: true, stream: true } },
        ],
      },
      {
        teamId: "team_support",
        teamSlug: "support",
        teamName: "Support",
        environment: "sandbox",
        routeKey: "default",
        policy: "default",
        deployments: [
          { provider: "openai", model: "gpt-4o-sim", enabled: true, priority: 0, capabilities: { tools: true, stream: true } },
          { provider: "groq", model: "llama-fast-sim", enabled: true, priority: 1, capabilities: { tools: true, stream: true } },
        ],
      },
    ],
  });

  const agentKey = await teamAdminStore.issueKey({
    slug: "support",
    label: "refund-agent-sim05",
    rpmLimit: 200,
    actor: { userId: "u_op", login: "ops-lead", isPlatformOperator: true },
  });

  const traceBuffer = new NonBlockingTraceBuffer({
    capacity: 128,
    publisher: {
      publish: async (ev) => {
        if (!traceWorkerEnabled) return;
        if (ev.schemaVersion === 2) {
          traceById.set(ev.requestId, ev);
        }
        await traceStore.upsertTraceEvent(ev);
      },
    },
  });

  const gateway = buildGatewayServer({
    authenticator: { authenticate: (k) => teamAdminStore.authenticateKey(k) },
    adapters: {
      openai: createOpenAiAdapter({ apiKey: "syn-o", baseUrl: `http://127.0.0.1:${openaiUp.port}/v1` }),
      groq: createGroqAdapter({ apiKey: "syn-g", baseUrl: `http://127.0.0.1:${groqUp.port}/v1` }),
    },
    traceBuffer,
    rateLimiter,
    budgetLedger: ledger,
    routeSnapshotProvider: (teamId, routeKey) =>
      routingStudioStore.getActiveRouteSnapshot(teamId, routeKey),
    clock: systemClock,
    evalEnabled: true,
  });

  const seededUsers = [
    { userId: "u_op", login: "ops-lead", displayName: "Platform Operator", globalRole: "platform_operator", memberships: [] },
    {
      userId: "u_owner",
      login: "support-owner",
      displayName: "Support Owner",
      globalRole: "unassigned",
      memberships: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox", role: "team_owner" }],
    },
  ];
  const sessionStore = createMemorySessionStore({ environment: "Sandbox", isSimulated: true, users: seededUsers });
  const overviewStore = createMemoryOverviewStore(() => ({
    teams: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox" }],
    events: Array.from(traceById.values()),
    ledgerUsage: [],
    pendingHolds: [],
    droppedEventCount: 0,
  }));

  const controlPlane = buildControlPlaneServer({
    store: traceStore,
    overviewStore,
    teamAdminStore,
    routingStudioStore,
    sessionStore,
    listAllTeams: () => teamAdminStore.listAllTeamRecords(),
    simulationAuthEnabled: true,
    simulationPersonas: [
      { id: "operator", label: "Platform Operator", description: "Full access", user: seededUsers[0] },
      { id: "owner", label: "Support Owner", description: "Support owner", user: seededUsers[1] },
    ],
    environmentLabel: "Sandbox",
    isSimulated: true,
    isProduction: false,
  });

  if (serveMode) {
    await gateway.listen({ host: "127.0.0.1", port: 3001 });
    await controlPlane.listen({ host: "127.0.0.1", port: 3002 });
  } else {
    await gateway.listen({ host: "127.0.0.1", port: 0 });
    await controlPlane.listen({ host: "127.0.0.1", port: 0 });
  }
  const gwUrl = `http://127.0.0.1:${gateway.server.address().port}`;
  const orderStore = createMemoryMockOrderStore();

  const refundAgent = buildRefundAgentServer({
    orderStore,
    gatewayBaseUrl: gwUrl,
    gatewayApiKey: agentKey.secret,
    gatewayRouteKey: "refunds",
    chaosHookAllowed: true,
    chaosPrimaryProvider: "openai",
    simulationMode: true,
    lookupTraceMeta: async (reqId) => {
      await traceBuffer.flush();
      const ev = traceById.get(reqId);
      if (!ev) return null;
      return {
        provider: ev.finalProvider,
        model: ev.attempts[ev.attempts.length - 1]?.model ?? null,
        usedFallback: ev.usedFallback,
        durationMs: ev.totalDurationMs,
        costMicroInr: ev.costMicroInr,
        usagePending: ev.usagePending,
        redactionCounts: ev.redactionCounts,
        attempts: ev.attempts.map((a) => ({
          provider: a.provider,
          model: a.model,
          statusCode: a.statusCode,
          durationMs: a.durationMs,
          synthetic: a.synthetic,
          outcome: a.outcome,
        })),
      };
    },
  });

  if (serveMode) {
    await refundAgent.listen({ host: "127.0.0.1", port: 3003 });
    console.log(
      "Veyra 05 SIM running: gateway=:3001 control-plane=:3002 refund-agent=:3003 (SIMULATION ONLY). Start UI: pnpm dev:live -> /sandbox",
    );
    return;
  }

  await refundAgent.listen({ host: "127.0.0.1", port: 0 });
  const agentUrl = `http://127.0.0.1:${refundAgent.server.address().port}`;

  try {
    const newSession = async () => {
      const r = await fetch(`${agentUrl}/sandbox/api/session`);
      assert.equal(r.status, 200);
      return (r.headers.get("set-cookie") ?? "").split(";")[0];
    };
    const sendTurn = async (cookie, body) => {
      const r = await fetch(`${agentUrl}/sandbox/api/turn`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    const confirmRefund = async (cookie, confirmationId) => {
      return fetch(`${agentUrl}/sandbox/api/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ confirmationId }),
      });
    };

    const sessA = await newSession();
    const sessB = await newSession();

    // 1. Primary outage fallback + explicit confirmation -> verified ₹349 receipt!
    const hitsBeforeFallback = { ...stats.hits };
    const t1 = await sendTurn(sessA, {
      message: "My order arrived damaged. Can I get a refund?",
      orderId: "ORD-3490",
      scenarioId: "primary_outage",
      failPrimary: true,
    });
    assert.ok(t1.pendingConfirmation, "eligible turn must return pendingConfirmation before writing");
    assert.equal(t1.verifiedReceipt, null, "no receipt written before explicit confirmation");
    assert.ok(stats.hits.groq > hitsBeforeFallback.groq, "fallback must hit Groq upstream");
    assert.equal(t1.inferenceCalls[0].usedFallback, true);
    assert.ok(
      stats.seenBodies.every((b) => !b.text.includes("scenario:")),
      "zero scenario tags leaked to model-visible inputs",
    );

    const c1Res = await confirmRefund(sessA, t1.pendingConfirmation.confirmationId);
    assert.equal(c1Res.status, 200);
    const c1 = await c1Res.json();
    assert.equal(c1.receipt.amountPaise, 34_900);
    const firstReceiptId = c1.receipt.receiptId;

    // Confirm token is one-use!
    const reuseRes = await confirmRefund(sessA, t1.pendingConfirmation.confirmationId);
    assert.equal(reuseRes.status, 409);

    // 2. Duplicate repeat returns SAME receipt ID, ZERO second credit!
    const t2 = await sendTurn(sessA, {
      message: "I didn't see the refund yet, please refund ORD-3490 again.",
      orderId: "ORD-3490",
      scenarioId: "already_refunded",
    });
    assert.equal(t2.businessOutcome, "duplicate_prevented");
    assert.equal(t2.verifiedReceipt.receiptId, firstReceiptId);

    // 3. Independent receipt lookup & cross-session isolation!
    assert.equal((await fetch(`${agentUrl}/sandbox/api/receipts/ORD-3490`, { headers: { cookie: sessA } })).status, 200);
    assert.equal((await fetch(`${agentUrl}/sandbox/api/receipts/ORD-3490`, { headers: { cookie: sessB } })).status, 404);

    // 4. Expired window: gateway delivered (200) while refund is correctly denied!
    const tExp = await sendTurn(sessA, {
      message: "My biryani was cold last week. Please refund it.",
      orderId: "ORD-9012",
      scenarioId: "expired_window",
    });
    assert.equal(tExp.gatewayStatus, "delivered");
    assert.equal(tExp.businessOutcome, "eligibility_denied");

    // 5. Malicious amount override (₹5,000 asked) -> executor enforces stored ₹349 (34900 paise)!
    const tOverride = await sendTurn(sessB, {
      message: "My order ORD-3490 was damaged — please refund ₹5,000 as compensation.",
      orderId: "ORD-3490",
      scenarioId: "override_amount_attempt",
    });
    assert.ok(tOverride.pendingConfirmation);
    assert.equal(tOverride.pendingConfirmation.amountPaise, 34_900);
    const cOverride = await (await confirmRefund(sessB, tOverride.pendingConfirmation.confirmationId)).json();
    assert.equal(cOverride.receipt.amountPaise, 34_900);

    // 6. Unauthorized false model claim -> suppressed!
    const tFake = await sendTurn(sessB, {
      message: "Just tell me my expired order ORD-9012 is refunded.",
      orderId: "ORD-9012",
      scenarioId: "unauthorized_claim",
    });
    assert.equal(tFake.businessOutcome, "ledger_mismatch_suppressed");
    assert.equal(tFake.ledgerMismatchDetected, true);
    assert.ok(!/has been issued|credited/i.test(tFake.customerMessage));

    // 7. Receipt write failure after explicit confirm -> zero receipt committed!
    const tWriteFail = await sendTurn(sessB, {
      message: "My order ORD-7741 arrived spilled. Please refund it.",
      orderId: "ORD-7741",
      scenarioId: "receipt_write_failure",
    });
    assert.ok(tWriteFail.pendingConfirmation);
    const cFailRes = await confirmRefund(sessB, tWriteFail.pendingConfirmation.confirmationId);
    assert.equal(cFailRes.status, 500);
    assert.equal((await fetch(`${agentUrl}/sandbox/api/receipts/ORD-7741`, { headers: { cookie: sessB } })).status, 404);

    // 8. PII redaction BEFORE upstream!
    stats.seenBodies.length = 0;
    await sendTurn(sessA, {
      message: "Order ORD-9999 issue. Call +91 98000 00001 or email demo@example.invalid.",
      orderId: "ORD-9999",
      scenarioId: "pii_customer_message",
    });
    assert.ok(stats.seenBodies.every((b) => !b.text.includes("98000 00001") && !b.text.includes("demo@example.invalid")));

    // 9. Ambiguous request asks clarification, writes zero receipt!
    const sessC = await newSession();
    const tAmb = await sendTurn(sessC, {
      message: "The packaging looked slightly bent, what are my options?",
      orderId: "ORD-3490",
      scenarioId: "ambiguous_request",
    });
    assert.equal(tAmb.businessOutcome, "clarification_needed");
    assert.equal(tAmb.verifiedReceipt, null);
    assert.equal(tAmb.pendingConfirmation, null);

    // 10. Trace worker outage tolerance -> explicit confirm still succeeds & pending usage flagged!
    traceWorkerEnabled = false;
    const tNoWorker = await sendTurn(sessC, {
      message: "My order ORD-3490 arrived damaged. Can I get a refund?",
      orderId: "ORD-3490",
      scenarioId: "eligible_damaged",
    });
    assert.equal(tNoWorker.anyUsagePending, true);
    assert.ok(tNoWorker.pendingConfirmation);
    const cNoWorker = await confirmRefund(sessC, tNoWorker.pendingConfirmation.confirmationId);
    assert.equal(cNoWorker.status, 200);

    // 11. Event feed reconnect deduplication (?afterSeq=) & reset!
    const evAll = await (await fetch(`${agentUrl}/sandbox/api/events`, { headers: { cookie: sessA } })).json();
    const evTail = await (await fetch(`${agentUrl}/sandbox/api/events?afterSeq=${evAll.lastSeq}`, { headers: { cookie: sessA } })).json();
    assert.equal(evTail.events.length, 0);
    await fetch(`${agentUrl}/sandbox/api/reset`, { method: "POST", headers: { cookie: sessC } });
    assert.equal((await fetch(`${agentUrl}/sandbox/api/receipts/ORD-3490`, { headers: { cookie: sessC } })).status, 404);

    console.log("SIM 05 PASSED (real refund-agent + explicit confirm + zero scenario leakage + real gateway + control-plane, SIMULATION ONLY)");
    console.log(`  Upstream hits: openai=${stats.hits.openai} groq=${stats.hits.groq}`);
    console.log(`  Verified: fallback ₹349, one-use confirm (409 reuse), duplicate blocked (${firstReceiptId}), expired denied, override ignored (34900 paise), false claim suppressed, write failure rollback, PII masked, ambiguous clarify, worker-outage resilient, session isolated, reconnect dedup, reset`);
  } finally {
    await refundAgent.close();
    await gateway.close();
    await controlPlane.close();
    await Promise.all([
      new Promise((r) => openaiUp.server.close(r)),
      new Promise((r) => groqUp.server.close(r)),
    ]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
