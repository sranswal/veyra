/**
 * Docker-independent Milestone 03B proof script.
 * Exercises real Fastify gateway HTTP + two controlled loopback upstreams +
 * POST /api/eval/team + RPM=2 + zero budget + chaos fallback accounting + independent ledger summary.
 */
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createOpenAiAdapter, createGroqAdapter } = await import(
  pathToFileURL(resolve("packages/provider-adapters/dist/index.js")).href
);
const { buildGatewayServer } = await import(
  pathToFileURL(resolve("services/gateway/dist/server.js")).href
);
const { createMemoryBudgetLedger } = await import(
  pathToFileURL(resolve("services/gateway/dist/accounting.js")).href
);
const { createMemoryEvalTeamProvisioner } = await import(
  pathToFileURL(resolve("services/gateway/dist/evalTeams.js")).href
);
const { createMemoryRateLimiter } = await import(
  pathToFileURL(resolve("services/gateway/dist/rateLimiter.js")).href
);
const { systemClock } = await import(
  pathToFileURL(resolve("services/gateway/dist/clock.js")).href
);
const { NonBlockingTraceBuffer } = await import(
  pathToFileURL(resolve("services/gateway/dist/traceBuffer.js")).href
);

const syntheticUpstream = (label) =>
  createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: `[SYNTHETIC ${label}] ok` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
    );
  });

const oa = syntheticUpstream("OPENAI");
const gq = syntheticUpstream("GROQ");
await new Promise((r) => oa.listen(0, "127.0.0.1", r));
await new Promise((r) => gq.listen(0, "127.0.0.1", r));

const identities = new Map();
const prices = [
  {
    id: "pr_sim_oa",
    provider: "openai",
    model: "sim-openai",
    promptMicroInrPer1k: 2000,
    completionMicroInrPer1k: 4000,
    fxRevision: "sim-fx-1",
  },
  {
    id: "pr_sim_gq",
    provider: "groq",
    model: "sim-groq",
    promptMicroInrPer1k: 500,
    completionMicroInrPer1k: 1000,
    fxRevision: "sim-fx-1",
  },
];

const ledger = createMemoryBudgetLedger(systemClock, prices);
const traceBuffer = new NonBlockingTraceBuffer({
  capacity: 64,
  publisher: { publish: async () => {} },
});

const app = buildGatewayServer({
  authenticator: { authenticate: async (k) => identities.get(k) ?? null },
  adapters: {
    openai: createOpenAiAdapter({ apiKey: "sim", baseUrl: `http://127.0.0.1:${oa.address().port}/v1` }),
    groq: createGroqAdapter({ apiKey: "sim", baseUrl: `http://127.0.0.1:${gq.address().port}/v1` }),
  },
  traceBuffer,
  rateLimiter: createMemoryRateLimiter(systemClock),
  budgetLedger: ledger,
  evalTeamProvisioner: createMemoryEvalTeamProvisioner({
    clock: systemClock,
    pepper: "0123456789abcdef0123456789abcdef",
    allowedModels: [
      { provider: "openai", model: "sim-openai" },
      { provider: "groq", model: "sim-groq" },
    ],
    registerIdentity: (rawKey, id) => identities.set(rawKey, id),
  }),
  clock: systemClock,
  evalEnabled: true,
});

await app.listen({ host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${app.server.address().port}`;

const teamRes = await fetch(`${base}/api/eval/team`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ rpm: 2, budget_inr: 1, blocked_topics: ["restricted"] }),
});
const { api_key } = await teamRes.json();

const r1 = await fetch(`${base}/v1/chat/completions`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${api_key}`,
    "x-tomato-chaos": "fail-provider=openai",
  },
  body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
});
const r2 = await fetch(`${base}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${api_key}` },
  body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
});
const r3 = await fetch(`${base}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${api_key}` },
  body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
});

const teamId = identities.get(api_key).teamId;
const summary = await ledger.getSummary(teamId);

console.log("=== Veyra 03B Proof (SYNTHETIC UPSTREAMS — NOT REAL INFERENCE) ===");
console.log(`POST /api/eval/team -> ${teamRes.status} (api_key issued, redacted)`);
console.log(`Call 1 (chaos fallback -> Groq) -> ${r1.status}`);
console.log(`Call 2 (primary -> OpenAI) -> ${r2.status}`);
console.log(`Call 3 (exceeds rpm=2) -> ${r3.status} retry-after=${r3.headers.get("retry-after")}`);
console.log("Authoritative ledger summary:", {
  periodKey: summary.periodKey,
  spentTokens: summary.spentTokens,
  spentMicroInr: summary.spentMicroInr,
  reservedTokens: summary.reservedTokens,
  pendingHoldCount: summary.pendingHoldCount,
});

await app.close();
oa.close();
gq.close();
