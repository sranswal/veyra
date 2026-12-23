/**
 * Docker-independent local simulation for Milestone 03A.
 *
 * Boots:
 *  - Two synthetic loopback HTTP upstreams (OpenAI-compatible + Groq-compatible, CLEARLY LABELED SYNTHETIC)
 *  - Real Fastify gateway with routing, breaker, chaos hook (TOMATO_EVAL_ENABLED=true) and pre-commit SSE
 *  - Real TraceWorker consuming an in-memory queue -> in-memory TraceStore
 *  - Real Fastify control-plane read API (loopback dev auth)
 *
 * Demonstrates:
 *  1. X-Tomato-Chaos: fail-provider=openai forces the primary to fail synthetically (never hits upstream or breaker).
 *  2. Gateway transparently falls back to synthetic Groq upstream and streams a tool call with single [DONE].
 *  3. Control-plane returns ONE request with TWO ordered attempts (ordinal 1 synthetic OpenAI 503, ordinal 2 Groq 200).
 *  4. Outcome remains "unverified" (never pretends a business action succeeded).
 *
 * Usage:
 *   node scripts/sim-local.mjs           # run automated demonstration & exit
 *   node scripts/sim-local.mjs --serve   # keep control-plane + gateway running on loopback for live console inspection
 */
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const requiredDist = [
  "packages/contracts/dist/index.js",
  "packages/db/dist/index.js",
  "packages/provider-adapters/dist/index.js",
  "services/gateway/dist/server.js",
  "services/gateway/dist/breaker.js",
  "services/gateway/dist/clock.js",
  "services/gateway/dist/traceBuffer.js",
  "services/trace-worker/dist/worker.js",
  "services/control-plane/dist/server.js",
];

for (const rel of requiredDist) {
  if (!existsSync(resolve(process.cwd(), rel))) {
    console.error(`Missing built artifact: ${rel}. Run workspace build first.`);
    process.exit(1);
  }
}

const { createMemoryTraceStore } = await import(
  pathToFileURL(resolve("packages/db/dist/index.js")).href
);
const { createOpenAiAdapter, createGroqAdapter } = await import(
  pathToFileURL(resolve("packages/provider-adapters/dist/index.js")).href
);
const { buildGatewayServer } = await import(
  pathToFileURL(resolve("services/gateway/dist/server.js")).href
);
const { createMemoryCircuitBreaker } = await import(
  pathToFileURL(resolve("services/gateway/dist/breaker.js")).href
);
const { systemClock } = await import(
  pathToFileURL(resolve("services/gateway/dist/clock.js")).href
);
const { NonBlockingTraceBuffer } = await import(
  pathToFileURL(resolve("services/gateway/dist/traceBuffer.js")).href
);
const { TraceWorker } = await import(
  pathToFileURL(resolve("services/trace-worker/dist/worker.js")).href
);
const { buildControlPlaneServer, createLoopbackDevSessionResolver } = await import(
  pathToFileURL(resolve("services/control-plane/dist/server.js")).href
);

const serveMode = process.argv.includes("--serve");
const simKey = "vy_sim_local_synthetic_key_not_a_secret";

// Two controlled loopback synthetic HTTP upstreams
let openAiHits = 0;
let groqHits = 0;

const openAiUpstream = createServer((req, res) => {
  openAiHits += 1;
  req.resume();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "sim-openai-1",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "[SYNTHETIC OPENAI] ok" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    }),
  );
});

const groqUpstream = createServer((req, res) => {
  groqHits += 1;
  req.resume();
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.write(
    'data: {"id":"sim-groq-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_sim_1","type":"function","function":{"name":"ping_","arguments":"{\\"tar"}}]}}]}\n\n',
  );
  setTimeout(() => {
    res.write(
      'data: {"id":"sim-groq-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"get","arguments":"get\\":\\"demo\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    );
    res.write(
      'data: {"id":"sim-groq-1","choices":[],"x_groq":{"usage":{"prompt_tokens":28,"completion_tokens":14,"total_tokens":42}}}\n\n',
    );
    res.write("data: [DONE]\n\n");
    res.end();
  }, 40);
});

await new Promise((r) => openAiUpstream.listen(0, "127.0.0.1", r));
await new Promise((r) => groqUpstream.listen(0, "127.0.0.1", r));

const openAiPort = openAiUpstream.address().port;
const groqPort = groqUpstream.address().port;

// In-memory queue + store simulating Redis Streams + PostgreSQL (clearly labeled synthetic)
const streamQueue = [];
let streamSeq = 0;
const store = createMemoryTraceStore();
const worker = new TraceWorker({
  store,
  queue: {
    ensureGroup: async () => {},
    readNew: async (count) => streamQueue.splice(0, count),
    claimStale: async () => [],
    ack: async () => {},
  },
});
await worker.init();

const traceBuffer = new NonBlockingTraceBuffer({
  capacity: 64,
  publisher: {
    publish: async (event) => {
      streamSeq += 1;
      streamQueue.push({ id: `${streamSeq}-0`, payload: JSON.stringify(event) });
      await worker.runBatch({ batchSize: 10, blockMs: 0, reclaimIdleMs: 15_000 });
    },
  },
});

const breaker = createMemoryCircuitBreaker(systemClock);
const gateway = buildGatewayServer({
  authenticator: {
    authenticate: async (key) =>
      key === simKey
        ? {
            keyId: "sim-key-1",
            teamId: "team-sim-support",
            teamSlug: "support",
            teamName: "Support (Synthetic Sim)",
            environment: "local",
            defaultProvider: "openai",
            defaultModel: "sim-openai-primary",
            allowedModels: [
              { provider: "openai", model: "sim-openai-primary" },
              { provider: "groq", model: "sim-groq-backup" },
            ],
          }
        : null,
  },
  adapters: {
    openai: createOpenAiAdapter({
      apiKey: "sim-openai-not-real",
      baseUrl: `http://127.0.0.1:${openAiPort}/v1`,
    }),
    groq: createGroqAdapter({
      apiKey: "sim-groq-not-real",
      baseUrl: `http://127.0.0.1:${groqPort}/v1`,
    }),
  },
  traceBuffer,
  circuitBreaker: breaker,
  clock: systemClock,
  evalEnabled: true,
  defaultPolicy: "default",
});

const controlPlane = buildControlPlaneServer({
  store,
  sessionResolver: createLoopbackDevSessionResolver({
    enabled: true,
    isProduction: false,
    defaultSlug: "support",
    lookupTeamBySlug: async (slug) =>
      slug === "support"
        ? {
            id: "team-sim-support",
            slug: "support",
            name: "Support (Synthetic Sim)",
            environment: "local",
          }
        : null,
  }),
});

const gatewayPort = serveMode ? 3001 : 0;
const controlPort = serveMode ? 3002 : 0;
await gateway.listen({ host: "127.0.0.1", port: gatewayPort });
await controlPlane.listen({ host: "127.0.0.1", port: controlPort });

const gwAddr = gateway.server.address().port;
const cpAddr = controlPlane.server.address().port;

// 1. Verify GET /api/eval/providers
const evalProvidersRes = await fetch(`http://127.0.0.1:${gwAddr}/api/eval/providers`);
const evalProviders = await evalProvidersRes.json();

// 2. Send streaming tool-call request forcing primary provider failure via X-Tomato-Chaos
const chatRes = await fetch(`http://127.0.0.1:${gwAddr}/v1/chat/completions`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${simKey}`,
    "x-tomato-chaos": "fail-provider=openai",
  },
  body: JSON.stringify({
    model: "auto",
    stream: true,
    tools: [
      {
        type: "function",
        function: {
          name: "ping_status",
          parameters: {
            type: "object",
            properties: { target: { type: "string" } },
          },
        },
      },
    ],
    messages: [{ role: "user", content: "Synthetic chaos fallback demo." }],
  }),
});

const requestId = chatRes.headers.get("x-request-id");
const streamText = await chatRes.text();
await traceBuffer.flush();

// 3. Retrieve persisted trace through real control-plane read API
const traceRes = await fetch(
  `http://127.0.0.1:${cpAddr}/api/requests/${encodeURIComponent(requestId ?? "")}`,
);
const tracePayload = await traceRes.json();
const trace = tracePayload.trace;
const breakerSnap = await breaker.snapshot("veyra:cb:openai:sim-openai-primary:default");

console.log("=== Veyra Local Simulation (SYNTHETIC UPSTREAMS — NOT REAL INFERENCE) ===");
console.log(`GET /api/eval/providers -> ${evalProvidersRes.status}`, evalProviders);
console.log(`POST /v1/chat/completions -> ${chatRes.status} requestId=${requestId}`);
console.log(`Stream saw [DONE] once: ${(streamText.match(/data: \[DONE\]/g) ?? []).length === 1}`);
console.log(`OpenAI upstream hits (must be 0 due to chaos): ${openAiHits}`);
console.log(`Groq upstream hits (must be 1): ${groqHits}`);
console.log(`OpenAI breaker state after chaos (must stay closed / 0 failures): ${breakerSnap.state} (${breakerSnap.consecutiveFailures})`);
console.log(`Control-plane GET /api/requests/${requestId} -> ${traceRes.status}`);
console.log(`  gatewayStatus=${trace?.gatewayStatus} usedFallback=${trace?.usedFallback} finalProvider=${trace?.finalProvider} outcome=${trace?.outcomeLabel}`);
console.log(
  "  ordered attempts:",
  trace?.attempts?.map((a) => ({
    ordinal: a.ordinal,
    provider: a.provider,
    statusCode: a.statusCode,
    synthetic: a.synthetic,
    isFallback: a.isFallback,
    outcome: a.outcome,
  })),
);

if (
  chatRes.status !== 200 ||
  openAiHits !== 0 ||
  groqHits !== 1 ||
  breakerSnap.state !== "closed" ||
  breakerSnap.consecutiveFailures !== 0 ||
  trace?.attempts?.length !== 2 ||
  trace?.finalProvider !== "groq" ||
  trace?.usedFallback !== true ||
  trace?.outcomeVerdict !== "unverified"
) {
  console.error("LOCAL SIMULATION ASSERTION FAILED");
  process.exitCode = 1;
} else {
  console.log("LOCAL SIMULATION PASSED (synthetic fallback + trace cardinality verified).");
}

if (serveMode) {
  console.log(`Serving synthetic local stack: gateway=http://127.0.0.1:${gwAddr} control-plane=http://127.0.0.1:${cpAddr}`);
  console.log("Run 'npx.cmd pnpm@10.12.1 dev:live' in another terminal to inspect this trace in the UI.");
  console.log("Press Ctrl+C to stop.");
  const stop = async () => {
    await gateway.close();
    await controlPlane.close();
    openAiUpstream.close();
    groqUpstream.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
} else {
  await gateway.close();
  await controlPlane.close();
  openAiUpstream.close();
  groqUpstream.close();
}
