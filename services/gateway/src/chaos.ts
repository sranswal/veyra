import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type {
  ChaosEventItem,
  ChaosExperimentResponse,
  ChaosRunSideResult,
  ChaosScenarioId,
  ProviderId,
  RouteDeploymentConfig,
  RoutePreviewProfile,
  RoutingPolicyId,
  TraceEventV2,
  TraceRecord,
} from "@veyra/contracts";
import { createMemoryTraceStore, traceEventToRecord } from "@veyra/db";
import {
  createGroqAdapter,
  createOpenAiAdapter,
  type ProviderAdapter,
} from "@veyra/provider-adapters";
import {
  createMemoryBudgetLedger,
  type PriceRevision,
} from "./accounting.js";
import { createMemoryCircuitBreaker } from "./breaker.js";
import { systemClock } from "./clock.js";
import { createMemoryRateLimiter } from "./rateLimiter.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

export interface ChaosRunRequest {
  sessionId: string;
  teamSlug: string;
  routeKey: string;
  scenario: ChaosScenarioId;
  policy: RoutingPolicyId;
  deployments: readonly RouteDeploymentConfig[];
  profile: RoutePreviewProfile;
}

export interface ChaosExperimentRunner {
  runExperiment(input: ChaosRunRequest): Promise<ChaosExperimentResponse>;
  resetSession(sessionId: string): Promise<{ clearedTraces: number }>;
  getSessionTrace(sessionId: string, traceId: string): Promise<TraceRecord | null>;
}

const MAX_RUNS_PER_SESSION = 20;
const SESSION_TTL_MS = 30 * 60 * 1000;
const SCENARIO_LABELS: Record<ChaosScenarioId, string> = {
  primary_unavailable: "Primary provider unavailable (chaos hook)",
  upstream_429: "Upstream 429 rate limited",
  timeout_before_first_event: "Timeout before first event",
  stream_interrupted_after_content: "Interruption after streaming begins",
  all_unavailable: "All providers unavailable",
};

interface SessionSandboxState {
  createdAtMs: number;
  lastUsedMs: number;
  runsUsed: number;
  traceStore: ReturnType<typeof createMemoryTraceStore>;
  eventsById: Map<string, TraceEventV2>;
}

interface SyntheticUpstreamMode {
  openai: "ok" | "429" | "stall" | "interrupt_after_content" | "503";
  groq: "ok" | "429" | "stall" | "interrupt_after_content" | "503";
  requiresTools: boolean;
}

function readBody(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.resume();
    req.on("end", () => resolve());
    req.on("error", () => resolve());
  });
}

function writeJsonResponse(res: ServerResponse, model: string, provider: string, requiresTools: boolean) {
  res.writeHead(200, { "content-type": "application/json" });
  const message = requiresTools
    ? {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `call_syn_${provider}`,
            type: "function",
            function: {
              name: "lookup_order",
              arguments: JSON.stringify({ order_id: "SYN-4821" }),
            },
          },
        ],
      }
    : {
        role: "assistant",
        content: `Synthetic response from ${provider} (${model}).`,
      };
  res.end(
    JSON.stringify({
      id: `chatcmpl_syn_${provider}_${randomUUID().slice(0, 8)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: requiresTools ? "tool_calls" : "stop",
        },
      ],
      usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
    }),
  );
}

function writeSseOkResponse(
  res: ServerResponse,
  model: string,
  provider: string,
  requiresTools: boolean,
) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const id = `chatcmpl_syn_${provider}_${randomUUID().slice(0, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  if (requiresTools) {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_syn_${provider}`,
                  type: "function",
                  function: { name: "lookup_order", arguments: '{"order_id":"' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'SYN-4821"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
      })}\n\n`,
    );
  } else {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          { index: 0, delta: { role: "assistant", content: `Synthetic ${provider} ` }, finish_reason: null },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          { index: 0, delta: { content: "ok." }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
      })}\n\n`,
    );
  }
  res.end("data: [DONE]\n\n");
}

function writeSseInterruptAfterContent(res: ServerResponse, model: string, provider: string) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl_syn_int_${provider}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        { index: 0, delta: { role: "assistant", content: "Partial answer before cut " }, finish_reason: null },
      ],
    })}\n\n`,
  );
  // Abruptly destroy socket after content chunk has already been flushed downstream.
  setTimeout(() => {
    res.destroy(new Error("Synthetic post-commit stream interruption"));
  }, 15);
}

function startSyntheticProviderServer(
  provider: "openai" | "groq",
  getMode: () => SyntheticUpstreamMode,
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let model = `${provider}-sim`;
        let wantsStream = false;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model?: string;
            stream?: boolean;
          };
          if (typeof parsed.model === "string") model = parsed.model;
          wantsStream = parsed.stream === true;
        } catch {
          // Ignore malformed JSON.
        }
        const state = getMode();
        const mode = provider === "openai" ? state.openai : state.groq;
        if (mode === "429") {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
          res.end(
            JSON.stringify({
              error: { message: `Synthetic 429 rate limit on ${provider}.`, type: "rate_limit_error" },
            }),
          );
          return;
        }
        if (mode === "503") {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: `Synthetic 503 outage on ${provider}.`, type: "server_error" },
            }),
          );
          return;
        }
        if (mode === "stall") {
          // Hold response past gateway firstEventTimeoutMs (configured to 180ms in sandbox).
          const timer = setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(504, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: { message: "Synthetic stall timed out." } }));
            }
          }, 900);
          req.on("close", () => clearTimeout(timer));
          return;
        }
        if (mode === "interrupt_after_content") {
          writeSseInterruptAfterContent(res, model, provider);
          return;
        }
        if (wantsStream) {
          writeSseOkResponse(res, model, provider, state.requiresTools);
        } else {
          writeJsonResponse(res, model, provider, state.requiresTools);
        }
      });
      if (!req.readable) void readBody(req);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function buildSideEvents(trace: TraceEventV2 | null): ChaosEventItem[] {
  if (!trace) return [];
  const items: ChaosEventItem[] = [];
  for (const a of trace.attempts) {
    items.push({
      ordinal: a.ordinal,
      kind: a.outcome === "interrupted"
        ? "interrupted"
        : a.outcome === "ok"
          ? a.isFallback
            ? "fallback"
            : "attempt"
          : a.attemptKind === "retry"
            ? "retry"
            : "error",
      provider: a.provider,
      model: a.model,
      synthetic: a.synthetic,
      statusCode: a.statusCode,
      durationMs: a.durationMs,
      timeToFirstTokenMs: a.timeToFirstTokenMs,
      detail: a.synthetic
        ? `Injected chaos skip (${a.errorCode ?? "chaos_fail_provider"}) — upstream was not called`
        : a.outcome === "interrupted"
          ? `Loopback stream interrupted after first content (${a.errorCode ?? "stream_interrupted"})`
          : a.outcome === "ok"
            ? `${a.isFallback ? "Fallback" : "Primary"} succeeded (HTTP ${a.statusCode})`
            : `Loopback failure HTTP ${a.statusCode} (${a.errorCode ?? a.outcome})`,
    });
  }
  return items;
}

/**
 * Isolated Chaos Playground runner:
 * - Executes the REAL Fastify gateway against private loopback synthetic HTTP upstreams.
 * - Uses completely isolated credentials, sandbox team, breaker, limiter, ledger, and trace scope per session.
 * - Never touches real provider health, production team policies, quotas, spend, or traces.
 */
export function createIsolatedChaosRunner(options: {
  prices: readonly PriceRevision[];
  candidateMetadata?: Record<
    string,
    {
      capabilities?: { tools?: boolean; stream?: boolean };
      approvedQualityScore?: number;
      qualitySource?: string;
    }
  >;
}): ChaosExperimentRunner {
  const sessions = new Map<string, SessionSandboxState>();
  let activeRuns = 0;

  const pruneSessions = () => {
    const now = Date.now();
    for (const [id, st] of sessions.entries()) {
      if (now - st.lastUsedMs > SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
  };

  const getOrCreateSession = (sessionId: string): SessionSandboxState => {
    pruneSessions();
    let st = sessions.get(sessionId);
    if (!st) {
      st = {
        createdAtMs: Date.now(),
        lastUsedMs: Date.now(),
        runsUsed: 0,
        traceStore: createMemoryTraceStore(),
        eventsById: new Map(),
      };
      sessions.set(sessionId, st);
    }
    st.lastUsedMs = Date.now();
    return st;
  };

  const executeSingleRun = async (params: {
    label: "Baseline" | "Fault injected";
    session: SessionSandboxState;
    teamSlug: string;
    routeKey: string;
    policy: RoutingPolicyId;
    deployments: readonly RouteDeploymentConfig[];
    profile: RoutePreviewProfile;
    upstreamMode: SyntheticUpstreamMode;
    chaosHeaderProvider?: ProviderId | null;
    forceStream?: boolean;
  }): Promise<ChaosRunSideResult> => {
    const openaiSrv = await startSyntheticProviderServer("openai", () => params.upstreamMode);
    const groqSrv = await startSyntheticProviderServer("groq", () => params.upstreamMode);

    const adapters: Partial<Record<ProviderId, ProviderAdapter>> = {
      openai: createOpenAiAdapter({
        apiKey: "synthetic-chaos-openai",
        baseUrl: `http://127.0.0.1:${openaiSrv.port}/v1`,
      }),
      groq: createGroqAdapter({
        apiKey: "synthetic-chaos-groq",
        baseUrl: `http://127.0.0.1:${groqSrv.port}/v1`,
      }),
    };

    const ephemeralKey = `vk_chaos_${randomBytes(16).toString("hex")}`;
    const sandboxTeamId = `chaos_${params.teamSlug}`;
    const capturedEvents: TraceEventV2[] = [];
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: {
        publish: async (ev) => {
          if (ev.schemaVersion === 2) {
            capturedEvents.push(ev);
            params.session.eventsById.set(ev.requestId, ev);
          }
          await params.session.traceStore.upsertTraceEvent(ev);
        },
      },
    });

    const firstEnabled =
      params.deployments.find((d) => d.enabled !== false) ?? params.deployments[0];
    const ledger = createMemoryBudgetLedger(systemClock, options.prices);
    const gateway = buildGatewayServer({
      authenticator: {
        authenticate: (tok) =>
          tok === ephemeralKey && firstEnabled
            ? Promise.resolve({
                keyId: `key_chaos_${sandboxTeamId}`,
                teamId: sandboxTeamId,
                teamSlug: params.teamSlug,
                teamName: `${params.teamSlug} (chaos sandbox)`,
                environment: "sandbox",
                defaultProvider: firstEnabled.provider,
                defaultModel: firstEnabled.model,
                policy: params.policy,
                allowedModels: params.deployments
                  .filter((d) => d.enabled !== false)
                  .map((d) => ({ provider: d.provider, model: d.model })),
                rpmLimit: null,
                tokenBudget: null,
                budgetMicroInr: null,
                blockedTopics: [],
              })
            : Promise.resolve(null),
      },
      adapters,
      traceBuffer,
      circuitBreaker: createMemoryCircuitBreaker(systemClock),
      rateLimiter: createMemoryRateLimiter(systemClock),
      budgetLedger: ledger,
      routeSnapshotProvider: () =>
        Promise.resolve({
          routeKey: params.routeKey,
          version: 0,
          policy: params.policy,
          defaultProvider: firstEnabled?.provider ?? "openai",
          defaultModel: firstEnabled?.model ?? "gpt-sim",
          deployments: params.deployments,
          blockedTopics: [],
        }),
      ...(options.candidateMetadata ? { candidateMetadata: options.candidateMetadata } : {}),
      clock: systemClock,
      evalEnabled: true,
      requestTimeoutMs: 2_500,
      firstEventTimeoutMs: 180,
      idleTimeoutMs: 350,
    });

    const wantsStream = params.forceStream ?? params.profile.requiresStream;
    const startMs = Date.now();
    let statusCode: number | null = null;
    let firstEventMs: number | null = null;
    let toolCallObserved = false;
    let interrupted = false;

    try {
      await gateway.listen({ host: "127.0.0.1", port: 0 });
      const addr = gateway.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${ephemeralKey}`,
        "x-tomato-route": params.routeKey,
      };
      if (params.chaosHeaderProvider) {
        headers["x-tomato-chaos"] = `fail-provider=${params.chaosHeaderProvider}`;
      }

      const payload: Record<string, unknown> = {
        model: params.profile.model || "auto",
        stream: wantsStream,
        max_tokens: 64,
        messages: [{ role: "user", content: "Synthetic chaos sandbox check for order SYN-4821." }],
      };
      if (params.profile.requiresTools) {
        payload.tools = [
          {
            type: "function",
            function: {
              name: "lookup_order",
              description: "Synthetic order lookup tool",
              parameters: { type: "object", properties: { order_id: { type: "string" } } },
            },
          },
        ];
      }

      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      statusCode = res.status;

      if (wantsStream && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let bodyText = "";
        try {
          let readRes = await reader.read();
          while (!readRes.done) {
            if (firstEventMs === null) firstEventMs = Date.now() - startMs;
            bodyText += decoder.decode(readRes.value, { stream: true });
            readRes = await reader.read();
          }
        } catch {
          interrupted = true;
        }
        if (bodyText.includes("lookup_order")) toolCallObserved = true;
        if (bodyText.includes("stream_interrupted") || bodyText.includes('"interrupted"')) {
          interrupted = true;
        }
      } else {
        const text = await res.text();
        firstEventMs = Date.now() - startMs;
        if (text.includes("lookup_order")) toolCallObserved = true;
      }

      await traceBuffer.flush();
      const trace = capturedEvents[0] ?? null;
      const totalDurationMs = Date.now() - startMs;
      const outcome: ChaosRunSideResult["outcome"] =
        interrupted || trace?.gatewayStatus === "interrupted"
          ? "interrupted"
          : trace?.gatewayStatus === "delivered"
            ? trace.usedFallback
              ? "recovered"
              : "delivered"
            : statusCode >= 200 && statusCode < 300
              ? "delivered"
              : "failed";

      const providerSequence = (trace?.attempts ?? []).map(
        (a) => `${a.provider}:${a.model}${a.synthetic ? " (injected skip)" : ""}`,
      );

      const gwTotalMs = trace?.totalDurationMs ?? totalDurationMs;
      const gwTtft =
        trace?.attempts.find((a) => a.timeToFirstTokenMs !== null)?.timeToFirstTokenMs ?? null;
      // Display first-token time ONLY for real streamed responses; non-stream shows total duration.
      const reportedFirstEventMs = wantsStream
        ? gwTtft !== null
          ? gwTtft
          : firstEventMs !== null
            ? Math.min(firstEventMs, gwTotalMs)
            : null
        : null;

      return {
        runLabel: params.label,
        outcome,
        statusCode,
        providerSequence,
        firstEventMs: reportedFirstEventMs,
        totalDurationMs: gwTotalMs,
        attemptCount: trace?.attempts.length ?? 0,
        toolCallObserved,
        simulatedCostMicroInr: trace?.costMicroInr ?? null,
        errorCode: trace?.errorCode ?? null,
        traceId: trace?.requestId ?? null,
        events: buildSideEvents(trace),
      };
    } finally {
      await gateway.close();
      await Promise.all([openaiSrv.close(), groqSrv.close()]);
    }
  };

  return {
    async runExperiment(input) {
      if (activeRuns >= 4) {
        throw new Error("Chaos sandbox is busy (bounded concurrency reached). Retry shortly.");
      }
      const session = getOrCreateSession(input.sessionId);
      if (session.runsUsed >= MAX_RUNS_PER_SESSION) {
        throw new Error("Chaos sandbox run limit reached for this session. Reset session to continue.");
      }
      activeRuns += 1;
      try {
        session.runsUsed += 1;
        const primaryEnabled =
          input.deployments.find((d) => d.enabled !== false)?.provider ?? "openai";
        const forceStream = input.scenario === "stream_interrupted_after_content";
        const baseline = await executeSingleRun({
          label: "Baseline",
          session,
          teamSlug: input.teamSlug,
          routeKey: input.routeKey,
          policy: input.policy,
          deployments: input.deployments,
          profile: input.profile,
          upstreamMode: { openai: "ok", groq: "ok", requiresTools: forceStream ? false : input.profile.requiresTools },
          forceStream,
        });

        // Pick fault target as the actual winning provider observed in baseline!
        const winnerProvider: ProviderId =
          baseline.providerSequence[0]?.startsWith("groq:") ? "groq" : primaryEnabled;

        const faultMode: SyntheticUpstreamMode = {
          openai: "ok",
          groq: "ok",
          requiresTools: forceStream ? false : input.profile.requiresTools,
        };
        let chaosHeaderProvider: ProviderId | null = null;
        if (input.scenario === "primary_unavailable") {
          chaosHeaderProvider = winnerProvider;
        } else if (input.scenario === "upstream_429") {
          faultMode[winnerProvider === "groq" ? "groq" : "openai"] = "429";
        } else if (input.scenario === "timeout_before_first_event") {
          faultMode[winnerProvider === "groq" ? "groq" : "openai"] = "stall";
        } else if (input.scenario === "stream_interrupted_after_content") {
          faultMode[winnerProvider === "groq" ? "groq" : "openai"] = "interrupt_after_content";
        } else {
          faultMode.openai = "503";
          faultMode.groq = "503";
        }

        const faultInjected = await executeSingleRun({
          label: "Fault injected",
          session,
          teamSlug: input.teamSlug,
          routeKey: input.routeKey,
          policy: input.policy,
          deployments: input.deployments,
          profile: input.profile,
          upstreamMode: faultMode,
          chaosHeaderProvider,
          forceStream,
        });

        let headline: string;
        let comparisonNote: string;
        if (faultInjected.outcome === "recovered") {
          headline = `Fallback recovered delivery via ${faultInjected.providerSequence[faultInjected.providerSequence.length - 1] ?? "backup"}.`;
          comparisonNote =
            "A fallback alone does not verify customer-facing business correctness — inspect the trace and tool output separately.";
        } else if (faultInjected.outcome === "interrupted") {
          headline = "Stream interrupted after content began — no backup answer spliced.";
          comparisonNote =
            "Once downstream bytes were emitted, Veyra terminated the stream honestly instead of switching providers mid-answer.";
        } else if (baseline.outcome === "failed" && faultInjected.outcome === "failed") {
          headline = "Both baseline and fault-injected runs failed.";
          comparisonNote =
            "Check deployment compatibility and enabled providers on this route draft before retrying.";
        } else if (faultInjected.outcome === "failed") {
          headline = "All compatible providers failed under injected outage.";
          comparisonNote =
            "Baseline succeeded, while the fault-injected run terminated with an error without touching production health.";
        } else {
          headline = "Fault-injected run completed directly.";
          comparisonNote = `Delta: ${faultInjected.totalDurationMs - baseline.totalDurationMs} ms vs baseline.`;
        }

        return {
          sessionId: input.sessionId,
          scenario: input.scenario,
          scenarioLabel: SCENARIO_LABELS[input.scenario],
          headline,
          comparisonNote,
          isolated: true,
          baseline,
          faultInjected,
          ranAtIso: new Date().toISOString(),
          remainingRunsInSession: Math.max(0, MAX_RUNS_PER_SESSION - session.runsUsed),
        };
      } finally {
        activeRuns -= 1;
      }
    },
    resetSession(sessionId) {
      const existing = sessions.get(sessionId);
      const cleared = existing?.eventsById.size ?? 0;
      sessions.delete(sessionId);
      return Promise.resolve({ clearedTraces: cleared });
    },
    getSessionTrace(sessionId, traceId) {
      const st = sessions.get(sessionId);
      const ev = st?.eventsById.get(traceId);
      if (!ev) return Promise.resolve(null);
      return Promise.resolve(traceEventToRecord(ev, `${ev.teamSlug} (chaos sandbox)`));
    },
  };
}
