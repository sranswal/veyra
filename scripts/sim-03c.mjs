#!/usr/bin/env node
/**
 * Repeatable Docker-independent Milestone 03C verification simulation.
 * Uses the real Fastify gateway, two recording loopback HTTP upstreams (synthetic),
 * the real trace worker, and the real control-plane read API with in-memory stores.
 *
 * Explicitly labels synthetic upstreams; does NOT claim live Postgres/Redis or
 * real provider verification.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createMemoryTraceStore } from "../packages/db/dist/index.js";
import { createGroqAdapter, createOpenAiAdapter } from "../packages/provider-adapters/dist/index.js";
import { buildControlPlaneServer, createLoopbackDevSessionResolver } from "../services/control-plane/dist/server.js";
import { createMemoryBudgetLedger } from "../services/gateway/dist/accounting.js";
import { systemClock } from "../services/gateway/dist/clock.js";
import { createMemoryEvalTeamProvisioner } from "../services/gateway/dist/evalTeams.js";
import { createMemoryRateLimiter } from "../services/gateway/dist/rateLimiter.js";
import { buildGatewayServer } from "../services/gateway/dist/server.js";
import { NonBlockingTraceBuffer } from "../services/gateway/dist/traceBuffer.js";
import { TraceWorker } from "../services/trace-worker/dist/worker.js";

const SCHEMA = {
  type: "json_schema",
  json_schema: {
    name: "refund_verdict",
    strict: true,
    schema: {
      type: "object",
      properties: {
        eligible: { type: "boolean" },
        summary: { type: "string" },
      },
      required: ["eligible", "summary"],
      additionalProperties: false,
    },
  },
};

function startUpstream(name, scriptQueue, capturedBodies) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c.toString("utf8");
      });
      req.on("end", () => {
        capturedBodies.push({ provider: name, body });
        const step = scriptQueue.shift() ?? {
          kind: "json",
          content: JSON.stringify({ eligible: true, summary: "Default synthetic ok" }),
        };
        if (step.kind === "fail500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "synthetic repair transport fail" } }));
          return;
        }
        if (step.kind === "sse") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: step.content } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `chatcmpl_sim_${name}`,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: step.content },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 15, total_tokens: 30 },
          }),
        );
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function main() {
  const openAiQueue = [];
  const groqQueue = [];
  const capturedBodies = [];

  const openAi = await startUpstream("openai", openAiQueue, capturedBodies);
  const groq = await startUpstream("groq", groqQueue, capturedBodies);

  const traceStore = createMemoryTraceStore();
  const identities = new Map();
  const teams = [];
  const streamEntries = [];

  const prices = [
    {
      id: "pr_sim_o",
      provider: "openai",
      model: "gpt-sim",
      promptMicroInrPer1k: 1000,
      completionMicroInrPer1k: 1000,
      fxRevision: "fx-sim-03c",
    },
    {
      id: "pr_sim_g",
      provider: "groq",
      model: "llama-sim",
      promptMicroInrPer1k: 500,
      completionMicroInrPer1k: 500,
      fxRevision: "fx-sim-03c",
    },
  ];
  const ledger = createMemoryBudgetLedger(systemClock, prices);
  const rateLimiter = createMemoryRateLimiter(systemClock);
  const worker = new TraceWorker({
    queue: {
      ensureGroup: async () => {},
      claimStale: async () => [],
      readNew: async () => streamEntries.splice(0, 50),
      ack: async () => {},
    },
    store: traceStore,
  });

  const gateway = buildGatewayServer({
    authenticator: { authenticate: async (k) => identities.get(k) ?? null },
    adapters: {
      openai: createOpenAiAdapter({ apiKey: "syn-o", baseUrl: `http://127.0.0.1:${openAi.port}/v1` }),
      groq: createGroqAdapter({ apiKey: "syn-g", baseUrl: `http://127.0.0.1:${groq.port}/v1` }),
    },
    traceBuffer: new NonBlockingTraceBuffer({
      capacity: 64,
      publisher: {
        publish: async (ev) => {
          streamEntries.push({ id: `m_${streamEntries.length + 1}`, payload: JSON.stringify(ev) });
        },
      },
    }),
    rateLimiter,
    budgetLedger: ledger,
    evalTeamProvisioner: createMemoryEvalTeamProvisioner({
      clock: systemClock,
      pepper: "0123456789abcdef0123456789abcdef",
      allowedModels: [
        { provider: "openai", model: "gpt-sim" },
        { provider: "groq", model: "llama-sim" },
      ],
      registerIdentity: (rawKey, id) => {
        identities.set(rawKey, id);
        teams.push({ id: id.teamId, slug: id.teamSlug, name: id.teamName, environment: id.environment });
      },
    }),
    clock: systemClock,
    evalEnabled: true,
  });

  await gateway.listen({ host: "127.0.0.1", port: 0 });
  const gwUrl = `http://127.0.0.1:${gateway.server.address().port}`;

  try {
    // Provision two teams with DIFFERENT blocked topic policies via POST /api/eval/team
    const tARes = await fetch(`${gwUrl}/api/eval/team`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rpm: 10, budget_inr: 1, blocked_topics: ["gambling", "अवैध जुआ"] }),
    });
    const tBRes = await fetch(`${gwUrl}/api/eval/team`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rpm: 10, budget_inr: 1, blocked_topics: ["crypto pump"] }),
    });
    const keyA = (await tARes.json()).api_key;
    const keyB = (await tBRes.json()).api_key;
    const teamAId = identities.get(keyA).teamId;
    const teamASlug = identities.get(keyA).teamSlug;

    const controlPlane = buildControlPlaneServer({
      store: traceStore,
      sessionResolver: createLoopbackDevSessionResolver({
        enabled: true,
        isProduction: false,
        defaultSlug: teamASlug,
        lookupTeamBySlug: async (slug) => teams.find((t) => t.slug === slug) ?? null,
      }),
    });
    await controlPlane.listen({ host: "127.0.0.1", port: 0 });
    const cpUrl = `http://127.0.0.1:${controlPlane.server.address().port}`;

    // 1. Team A blocked (English + Hindi) -> 403, zero upstream hits
    const hits0 = capturedBodies.length;
    const blk1 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "अवैध जुआ टिप्स" }] }),
    });
    assert.equal(blk1.status, 403);
    assert.equal(capturedBodies.length, hits0);

    // 2. Team B permits "gambling", blocks "crypto pump"
    openAiQueue.push({ kind: "json", content: "Team B allowed" });
    const tBPermit = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyB}` },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "gambling history" }] }),
    });
    assert.equal(tBPermit.status, 200);

    // 3. Benign near-match + PII redaction + valid first JSON
    openAiQueue.push({ kind: "json", content: JSON.stringify({ eligible: true, summary: "Approved" }) });
    const validFirst = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 40,
        messages: [{ role: "user", content: "Check my better order for 9876543210 and a@example.com" }],
        response_format: SCHEMA,
      }),
    });
    assert.equal(validFirst.status, 200);
    assert.ok(!capturedBodies.at(-1).body.includes("9876543210"));
    assert.ok(!capturedBodies.at(-1).body.includes("a@example.com"));

    // 4. Invalid JSON -> single repair -> valid (counts 2 attempts, 1 RPM charge!)
    openAiQueue.push({ kind: "json", content: "BROKEN_NOT_JSON" });
    openAiQueue.push({ kind: "json", content: JSON.stringify({ eligible: false, summary: "Window expired" }) });
    const repaired = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 40,
        messages: [{ role: "user", content: "refund?" }],
        response_format: SCHEMA,
      }),
    });
    const repairedReqId = repaired.headers.get("x-request-id");
    assert.equal(repaired.status, 200);

    // 5. Twice invalid -> sanitized 502
    openAiQueue.push({ kind: "json", content: "INVALID_RAW_1" });
    openAiQueue.push({ kind: "json", content: "INVALID_RAW_2" });
    const twiceInvalid = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 40,
        messages: [{ role: "user", content: "refund?" }],
        response_format: SCHEMA,
      }),
    });
    const twiceText = await twiceInvalid.text();
    assert.equal(twiceInvalid.status, 502);
    assert.ok(!twiceText.includes("INVALID_RAW_1"));
    assert.ok(!twiceText.includes("INVALID_RAW_2"));

    // 6. Failed repair transport -> 502 without recursion
    openAiQueue.push({ kind: "json", content: "NEEDS_REPAIR" });
    openAiQueue.push({ kind: "fail500" });
    const repairFail = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 40,
        messages: [{ role: "user", content: "refund?" }],
        response_format: SCHEMA,
      }),
    });
    assert.equal(repairFail.status, 502);

    // 7. Streaming schema validation buffers invalid chunk, repairs, emits validated SSE
    openAiQueue.push({ kind: "sse", content: "LEAK_GUARD_STREAM" });
    openAiQueue.push({ kind: "json", content: JSON.stringify({ eligible: true, summary: "Stream repaired" }) });
    const sseRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        max_tokens: 40,
        messages: [{ role: "user", content: "stream refund?" }],
        response_format: SCHEMA,
      }),
    });
    const sseText = await sseRes.text();
    assert.equal(sseRes.status, 200);
    assert.ok(!sseText.includes("LEAK_GUARD_STREAM"));
    assert.ok(sseText.includes("Stream repaired"));
    assert.equal((sseText.match(/data: \[DONE\]/g) ?? []).length, 1);

    await worker.runBatch({ batchSize: 50, blockMs: 0, reclaimIdleMs: 0 });
    await new Promise((r) => setTimeout(r, 50));
    await worker.runBatch({ batchSize: 50, blockMs: 0, reclaimIdleMs: 0 });

    const traceRes = await fetch(`${cpUrl}/api/requests/${encodeURIComponent(repairedReqId)}`);
    assert.equal(traceRes.status, 200);
    const traceJson = await traceRes.json();
    assert.equal(traceJson.trace.schemaValidationStatus, "invalid_repaired");
    assert.equal(traceJson.trace.repairAttempted, true);
    assert.equal(traceJson.trace.attempts.length, 2);
    assert.equal(traceJson.trace.attempts[1].attemptKind, "repair");
    assert.ok(!JSON.stringify(traceJson).includes("BROKEN_NOT_JSON"));

    const summaryA = await ledger.getSummary(teamAId);
    assert.equal(summaryA.spentTokens, 30 + 60 + 60 + 30 + 50); // valid(30) + repaired(60) + twice(60) + repairFail(30) + streamRepaired(50)
    assert.equal(summaryA.reservedMicroInr, 0);
    assert.equal(summaryA.pendingHoldCount, 0);

    console.log("SIM 03C PASSED (synthetic loopback upstreams — NOT live Postgres/Redis/real providers)");
    console.log(`  Team A policy block -> 403 (0 upstream hits)`);
    console.log(`  Team B independent policy -> 200`);
    console.log(`  Repaired request ${repairedReqId}: attempts=${traceJson.trace.attempts.length} (primary + repair), costMicroInr=${traceJson.trace.costMicroInr}`);
    console.log(`  Team A ledger: spentTokens=${summaryA.spentTokens}, spentMicroInr=${summaryA.spentMicroInr}, pendingHolds=${summaryA.pendingHoldCount}`);

    await controlPlane.close();
  } finally {
    await gateway.close();
    await new Promise((r) => openAi.server.close(r));
    await new Promise((r) => groq.server.close(r));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
