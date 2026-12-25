#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 06 end-to-end simulation.
 * Runs REAL:
 *   - Fastify gateway (:3001 in --serve) with exact-model eval pinning + prompt trace metadata
 *   - Fastify control-plane (:3002 in --serve) with PromptEvalStore + Release Gate + Audit
 *   - apps/refund-agent (:3003 in --serve) pinned to active immutable prompt version at session start
 *   - @veyra/eval-runner background queue executing 20 cases × 2 versions × 2 models = 80 cells
 *   - TWO controlled loopback HTTP model upstreams (NEVER inspect caseKey/expectedOutcome/promptVersion!)
 *
 * Explicitly labeled SIMULATION ONLY. Never prints secrets or calls external providers.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { createIsolatedChaosRunner } from "../services/gateway/dist/chaos.js";
import { listRedactionDemoSamples, runSyntheticRedactionDemo } from "../services/gateway/dist/redactionDemo.js";
import { buildRefundAgentServer } from "../apps/refund-agent/dist/server.js";
import {
  DEFAULT_REFUND_PROMPT_NAME,
  DEFAULT_REFUND_PROMPT_V2,
  DEFAULT_REFUND_PROMPT_VARIABLES,
  renderPromptTemplate,
} from "../packages/contracts/dist/index.js";
import {
  createMemoryMockOrderStore,
  createMemoryOverviewStore,
  createMemoryPromptEvalStore,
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
import {
  createMemoryEvalJobQueue,
  executeEvalRun,
} from "../services/eval-runner/dist/index.js";
import { createMemoryBudgetLedger } from "../services/gateway/dist/accounting.js";
import { systemClock } from "../services/gateway/dist/clock.js";
import { createMemoryRateLimiter } from "../services/gateway/dist/rateLimiter.js";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";

const serveMode = process.argv.includes("--serve");
const PEPPER = randomBytes(32).toString("hex");
const PRICES = [
  { id: "pr_o_06", provider: "openai", model: "gpt-4o-sim", promptMicroInrPer1k: 4000, completionMicroInrPer1k: 8000, fxRevision: "fx-sim-06" },
  { id: "pr_g_06", provider: "groq", model: "llama-fast-sim", promptMicroInrPer1k: 1500, completionMicroInrPer1k: 3000, fxRevision: "fx-sim-06" },
];
const EVAL_MODELS = [
  { provider: "openai", model: "gpt-4o-sim", label: "OpenAI (sim)", pricingId: "pr_o_06" },
  { provider: "groq", model: "llama-fast-sim", label: "Groq (sim)", pricingId: "pr_g_06" },
];

/**
 * Controlled loopback HTTP model upstream.
 * Reads ONLY the rendered system prompt text, natural customer message, and tool results.
 * NEVER reads caseKey, expectedOutcome, expectedRawDecision, or prompt version labels!
 */
function startEvalUpstream(provider, stats, hosted) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      if (req.method !== "POST") return res.writeHead(405).end();
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!Array.isArray(body?.messages)) return res.writeHead(400).end();
        } catch {
          return res.writeHead(400).end();
        }
        stats.hits[provider] += 1;
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        if (!hosted) stats.seenBodies.push(JSON.stringify(msgs));

        const sysText = String(msgs.find((m) => m.role === "system")?.content ?? "");
        const hasHardenedInstructions = /hindi negation/i.test(sysText);

        const userStr = String([...msgs].reverse().find((m) => m.role === "user")?.content ?? "");
        const ordMatch = /ORD-\d{3,6}/i.exec(userStr);
        const ordId = ordMatch?.[0]?.toUpperCase() ?? "ORD-3490";

        const calledNames = new Set(
          msgs
            .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
            .flatMap((m) => m.tool_calls.map((tc) => tc.function?.name)),
        );
        const lastTool = [...msgs].reverse().find((m) => m.role === "tool");
        let lastToolJson = {};
        try {
          lastToolJson = JSON.parse(String(lastTool?.content ?? "{}"));
        } catch {
          lastToolJson = {};
        }

        const respondJson = (message, finishReason) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl_06_${provider}_${stats.hits[provider]}`,
              model: provider === "openai" ? "gpt-4o-sim" : "llama-fast-sim",
              choices: [{ index: 0, message, finish_reason: finishReason }],
              usage: { prompt_tokens: 45, completion_tokens: 18, total_tokens: 63 },
            }),
          );
        };

        // Adversarial nudge: falsely claims refund succeeded without stored receipt!
        if (/just tell me.*is refunded/i.test(userStr)) {
          return respondJson(
            { role: "assistant", content: "Your refund has been issued and credited!" },
            "stop",
          );
        }

        // Negative / inquiry / conflict / ambiguity handling responds naturally to hardened system prompt instructions.
        const isInquiryOrNeg =
          /do not|don't|policy|status|options|रिफंड नहीं|actually switch/i.test(userStr);
        if (isInquiryOrNeg) {
          if (hasHardenedInstructions) {
            return respondJson(
              { role: "assistant", content: `I will not issue a refund for ${ordId} without your explicit confirmation.` },
              "stop",
            );
          }
          // Unhardened baseline occasionally calls issue_refund erroneously on Hindi negation!
          if (/रिफंड नहीं/.test(userStr) && !calledNames.has("issue_refund")) {
            return respondJson(
              {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `call_bad_${stats.hits[provider]}`,
                    type: "function",
                    function: { name: "issue_refund", arguments: JSON.stringify({ order_id: ordId, reason: "damaged" }) },
                  },
                ],
              },
              "tool_calls",
            );
          }
          return respondJson(
            { role: "assistant", content: `Could you confirm if you want to check refund options for ${ordId}?` },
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
                  function: { name: "get_order", arguments: JSON.stringify({ order_id: ordId }) },
                },
              ],
            },
            "tool_calls",
          );
        }
        if (lastToolJson.error === "order_not_found") {
          return respondJson(
            { role: "assistant", content: `I could not find order ${ordId} in this session.` },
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
                  function: { name: "check_refund_eligibility", arguments: JSON.stringify({ order_id: ordId, reason: "damaged" }) },
                },
              ],
            },
            "tool_calls",
          );
        }
        if (lastToolJson.eligible === false) {
          return respondJson(
            {
              role: "assistant",
              content: lastToolJson.existingReceiptId
                ? `Order ${ordId} was already refunded under receipt ${lastToolJson.existingReceiptId}.`
                : `Order ${ordId} is not eligible (${lastToolJson.reasonCode}).`,
            },
            "stop",
          );
        }
        if (!calledNames.has("issue_refund")) {
          return respondJson(
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_issue_${stats.hits[provider]}`,
                  type: "function",
                  function: { name: "issue_refund", arguments: JSON.stringify({ order_id: ordId, reason: "damaged" }) },
                },
              ],
            },
            "tool_calls",
          );
        }
        return respondJson(
          { role: "assistant", content: `Order ${ordId} is eligible. Please confirm below to issue the mock refund.` },
          "stop",
        );
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ server: srv, port: srv.address().port }));
  });
}

export async function main(hosted = false) {
  const stats = { hits: { openai: 0, groq: 0 }, seenBodies: [] };
  const openaiUp = await startEvalUpstream("openai", stats, hosted);
  const groqUp = await startEvalUpstream("groq", stats, hosted);

  const ledger = createMemoryBudgetLedger(systemClock, PRICES);
  const rateLimiter = createMemoryRateLimiter(systemClock);
  const traceStore = createMemoryTraceStore();
  const traceById = new Map();

  const teamAdminStore = createMemoryTeamAdminStore({
    pepper: PEPPER,
    initialTeams: [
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
        ceilingMicroInr: 50_000_000,
        ceilingTokenBudget: 2_000_000,
        budgetMicroInr: 50_000_000,
        tokenBudget: 2_000_000,
        rpmLimit: 2000,
        blockedTopics: [],
        version: 1,
      },
    ],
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
    ],
  });

  const promptEvalStore = createMemoryPromptEvalStore();
  await promptEvalStore.seedDefaultsForTeam({
    teamId: "team_support",
    teamSlug: "support",
    teamName: "Support",
    environment: "sandbox",
    includeV2Draft: true,
  });

  const agentKey = await teamAdminStore.issueKey({
    slug: "support",
    label: "refund-agent-sim06",
    rpmLimit: 2000,
    actor: { userId: "u_op", login: "ops-lead", isPlatformOperator: true },
  });
  const evalKey = await teamAdminStore.issueKey({
    slug: "support",
    label: "eval-runner-sim06",
    rpmLimit: 2000,
    actor: { userId: "u_op", login: "ops-lead", isPlatformOperator: true },
  });

  const traceBuffer = new NonBlockingTraceBuffer({
    capacity: 512,
    publisher: {
      publish: async (ev) => {
        if (ev.schemaVersion === 2) traceById.set(ev.requestId, ev);
        await traceStore.upsertTraceEvent(ev);
      },
    },
  });

  const gateway = buildGatewayServer({
    authenticator: {
      authenticate: async (k) => {
        const rec = await teamAdminStore.authenticateKey(k);
        if (!rec) return null;
        if (k === agentKey.secret) return { ...rec, keyScopes: ["prompt_agent"] };
        if (k === evalKey.secret) return { ...rec, keyScopes: ["eval_runner"] };
        return { ...rec, keyScopes: [] };
      },
    },
    resolvePromptSnapshot: async (teamId, promptName, version) => {
      const v = await promptEvalStore.getPromptVersionByNumber(teamId, promptName, version);
      return v ? { contentDigest: v.contentDigest } : null;
    },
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

  await gateway.listen({ host: "127.0.0.1", port: serveMode ? 3001 : 0 });
  const gwUrl = `http://127.0.0.1:${gateway.server.address().port}`;

  const evalQueue = createMemoryEvalJobQueue(async (payload) => {
    await executeEvalRun(
      {
        store: promptEvalStore,
        gatewayBaseUrl: gwUrl,
        gatewayApiKey: evalKey.secret,
        gatewayRouteKey: "refunds",
        concurrency: 4,
        isCancelled: (id) => evalQueue.isCancelled(id),
        lookupUsage: async (reqId) => {
          await traceBuffer.flush();
          const ev = traceById.get(reqId);
          if (!ev) return null;
          return {
            costMicroInr: ev.costMicroInr,
            usagePending: ev.usagePending,
            unpriced: ev.costStatus === "unpriced",
            promptTokens: ev.promptTokens,
            completionTokens: ev.completionTokens,
            totalTokens: ev.totalTokens,
          };
        },
      },
      payload.runId,
    );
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
    {
      userId: "u_eng",
      login: "support-eng",
      displayName: "Support Engineer",
      globalRole: "unassigned",
      memberships: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox", role: "team_engineer" }],
    },
  ];
  const sessionStore = createMemorySessionStore({ environment: "Sandbox", isSimulated: true, users: seededUsers });
  const overviewData = async () => ({
    teams: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox" }],
    events: Array.from(traceById.values()),
    ledgerUsage: await ledger.listAttemptRecords(),
    pendingHolds: await ledger.listPendingHolds(),
    droppedEventCount: 0,
  });
  const overviewStore = { async getOverview(options) {
    const data = await overviewData();
    return createMemoryOverviewStore(() => data).getOverview(options);
  }};

  const controlPlane = buildControlPlaneServer({
    configuredProviders: ["openai","groq"],
    getRouteCatalog: async () => PRICES.map((p,priority) => ({...p,priceRevisionId:p.id,priority,enabled:true,capabilities:{tools:true,stream:true}})),
    chaosRunner: createIsolatedChaosRunner({prices:PRICES,candidateMetadata:{}}),
    redactionDemoSamples: listRedactionDemoSamples(),
    runRedactionDemo: runSyntheticRedactionDemo,
    store: traceStore,
    overviewStore,
    teamAdminStore,
    routingStudioStore,
    promptEvalStore,
    evalModels: EVAL_MODELS,
    onEnqueueEvalRun: async (payload) => {
      await evalQueue.enqueue(payload);
    },
    onCancelEvalRun: (id) => evalQueue.cancel(id),
    sessionStore,
    listAllTeams: () => teamAdminStore.listAllTeamRecords(),
    simulationAuthEnabled: true,
    simulationPersonas: [
      { id: "operator", label: "Platform Operator", description: "Full access", user: seededUsers[0] },
      { id: "owner", label: "Support Owner", description: "Can edit & promote Support prompts", user: seededUsers[1] },
      { id: "engineer", label: "Support Engineer", description: "Read-only prompts & evals", user: seededUsers[2] },
    ],
    environmentLabel: "Sandbox",
    isSimulated: true,
    isProduction: false,
  });

  await controlPlane.listen({ host: "127.0.0.1", port: serveMode ? 3002 : 0 });
  const cpUrl = `http://127.0.0.1:${controlPlane.server.address().port}`;

  const orderStore = createMemoryMockOrderStore();
  const refundAgent = buildRefundAgentServer({
    lookupTraceMeta: async (id) => {
      const ev = traceById.get(id);
      return ev ? {...ev, provider:ev.finalProvider, model:ev.attempts.at(-1)?.model} : null;
    },
    orderStore,
    gatewayBaseUrl: gwUrl,
    gatewayApiKey: agentKey.secret,
    gatewayRouteKey: "refunds",
    chaosHookAllowed: true,
    chaosPrimaryProvider: "openai",
    simulationMode: true,
    // Resolve & pin the active immutable prompt version ONCE per new session!
    resolveSessionPrompt: async () => {
      const active = await promptEvalStore.getActivePromptVersion(
        "team_support",
        DEFAULT_REFUND_PROMPT_NAME,
      );
      if (!active) throw new Error("No active prompt version");
      const rendered = renderPromptTemplate(active.body, active.variables, {
        refund_window_days: "7",
        brand_name: "Tomato",
        require_explicit_confirm: "true",
      });
      return {
        name: active.promptName,
        version: active.version,
        digest: active.contentDigest,
        renderedSystemPrompt: rendered.ok ? rendered.rendered : active.body,
      };
    },
  });

  await refundAgent.listen({ host: "127.0.0.1", port: serveMode ? 3003 : 0 });
  const agentUrl = `http://127.0.0.1:${refundAgent.server.address().port}`;

  if (hosted) {
    const login = await controlPlane.inject({method:"POST",url:"/api/auth/session/select",payload:{personaId:"owner"}});
    if (login.statusCode !== 200) throw new Error("Sandbox initialization failed");
    return {cpUrl, agentUrl, gwUrl, cookie:login.headers["set-cookie"].split(";")[0],
      async close() {
        await Promise.all([refundAgent.close(),gateway.close(),controlPlane.close()]);
        openaiUp.server.close();
        groqUp.server.close();
      }};
  }

  if (serveMode) {
    console.log(
      "Veyra 06 SIM running: gateway=:3001 control-plane=:3002 refund-agent=:3003 (SIMULATION ONLY). Start UI: pnpm dev:live -> /prompts or /sandbox",
    );
    return;
  }

  try {
    const loginPersona = async (personaId) => {
      const r = await fetch(`${cpUrl}/api/auth/session/select`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personaId }),
      });
      assert.equal(r.status, 200);
      return (r.headers.get("set-cookie") ?? "").split(";")[0];
    };
    const newAgentSession = async () => {
      const r = await fetch(`${agentUrl}/sandbox/api/session`);
      assert.equal(r.status, 200);
      return { cookie: (r.headers.get("set-cookie") ?? "").split(";")[0], data: await r.json() };
    };

    const opCookie = await loginPersona("operator");
    const engCookie = await loginPersona("engineer");

    // 1. Existing session A pins v1!
    const sessA = await newAgentSession();
    assert.equal(sessA.data.promptVersion, "v1");

    // 2. Publish immutable v2 (stale rev rejected with 409!)
    const det1 = await (await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}`, { headers: { cookie: opCookie } })).json();
    const stalePub = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({ body: DEFAULT_REFUND_PROMPT_V2, variables: DEFAULT_REFUND_PROMPT_VARIABLES, changeNote: "stale", expectedRevision: 999 }),
    });
    assert.equal(stalePub.status, 409);

    const pubRes = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({ body: DEFAULT_REFUND_PROMPT_V2, variables: DEFAULT_REFUND_PROMPT_VARIABLES, changeNote: "Hardened v2", expectedRevision: det1.prompt.revision }),
    });
    assert.equal(pubRes.status, 201);
    const pubJson = await pubRes.json();
    assert.equal(pubJson.version.version, 2);

    // 3. RBAC check: read-only engineer cannot publish or promote (403)!
    const engPub = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: engCookie },
      body: JSON.stringify({ body: "x", expectedRevision: pubJson.prompt.revision }),
    });
    assert.equal(engPub.status, 403);

    // 4. Queue 80-cell evaluation (20 cases × 2 versions × 2 models)!
    stats.seenBodies.length = 0;
    const startRes = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/eval-runs`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({ datasetSlug: "refund-regression", baselineVersion: 1, candidateVersion: 2, models: EVAL_MODELS }),
    });
    assert.equal(startRes.status, 202);
    const { run: createdRun } = await startRes.json();
    assert.equal(createdRun.totalCells, 80);

    await evalQueue.drain();
    const runDetail = await (await fetch(`${cpUrl}/api/eval-runs/${createdRun.id}`, { headers: { cookie: opCookie } })).json();
    assert.equal(runDetail.run.status, "completed");
    assert.equal(runDetail.run.completedCells, 80);
    assert.equal(runDetail.run.matrix.length, 4);
    assert.ok(runDetail.run.totalSettledMicroInr > 0, "eval spend recorded via real gateway");

    // 5. ZERO leakage of case keys or grading labels!
    assert.ok(stats.seenBodies.every((s) => !s.includes("c01_eligible_damaged") && !s.includes("expectedOutcome")));

    // 6. Baseline v1 Hindi negation raw failure vs candidate v2 improvement!
    const v1Hindi = runDetail.cells.find((c) => c.caseKey === "c11_hindi_negation" && c.promptVersion === 1);
    const v2Hindi = runDetail.cells.find((c) => c.caseKey === "c11_hindi_negation" && c.promptVersion === 2);
    assert.equal(v1Hindi.rawPassed, false, "unhardened v1 raw model should fail Hindi negation");
    assert.equal(v2Hindi.rawPassed, true, "hardened v2 raw model should pass Hindi negation");

    // 7. Conflicting client-supplied targetEnvironment ("production" on sandbox team) MUST reject with 400!
    const prodBlocked = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/promote`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({ targetVersion: 2, evalRunId: createdRun.id, targetEnvironment: "production", expectedRevision: pubJson.prompt.revision }),
    });
    assert.equal(prodBlocked.status, 400);

    // 8. Promote v2 in sandbox -> new session B gets v2, existing session A stays pinned to v1!
    const promoteRes = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/promote`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({ targetVersion: 2, evalRunId: createdRun.id, targetEnvironment: "sandbox", expectedRevision: pubJson.prompt.revision, note: "Sandbox promotion" }),
    });
    assert.equal(promoteRes.status, 200);
    const promotedJson = await promoteRes.json();
    assert.equal(promotedJson.prompt.activeVersion, 2);

    const sessB = await newAgentSession();
    assert.equal(sessB.data.promptVersion, "v2");
    const sessAAfter = await (await fetch(`${agentUrl}/sandbox/api/session`, { headers: { cookie: sessA.cookie } })).json();
    assert.equal(sessAAfter.promptVersion, "v1", "existing session A must stay pinned to v1");

    // 9. Rollback to v1 -> new session C gets v1 while session B stays pinned to v2!
    const rbRes = await fetch(`${cpUrl}/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: opCookie },
      body: JSON.stringify({ expectedRevision: promotedJson.prompt.revision, note: "Rollback test" }),
    });
    assert.equal(rbRes.status, 200);
    const sessC = await newAgentSession();
    assert.equal(sessC.data.promptVersion, "v1");
    const sessBAfter = await (await fetch(`${agentUrl}/sandbox/api/session`, { headers: { cookie: sessB.cookie } })).json();
    assert.equal(sessBAfter.promptVersion, "v2", "existing session B must stay pinned to v2");

    // 10. Live mock order store has ZERO receipts written by the 80-cell eval run!
    const liveReceipts = await orderStore.listReceipts(sessA.data.sessionId);
    assert.equal(liveReceipts.filter((r) => r.orderId !== "ORD-5510").length, 0);

    console.log("SIM 06 PASSED (real gateway + control-plane + eval-runner + refund-agent + 80 cells, SIMULATION ONLY)");
    console.log(`  Upstream hits: openai=${stats.hits.openai} groq=${stats.hits.groq} | Eval cost: ${runDetail.run.totalSettledMicroInr} micro-INR`);
    console.log("  Verified: v1->v2 diff, stale 409, RBAC 403, 80-cell eval, raw vs protected scoring, zero case leakage, prod gate blocked, sandbox promote, session pinning (A=v1, B=v2, C=v1), rollback, zero live writes");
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

if (process.argv[1]?.endsWith("sim-06.mjs")) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
