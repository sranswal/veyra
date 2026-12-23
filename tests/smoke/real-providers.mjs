/**
 * Real-provider verification gate for Milestone 02.1.
 *
 * Usage:
 *   node tests/smoke/real-providers.mjs            # optional mode (skips cleanly when unconfigured)
 *   node tests/smoke/real-providers.mjs --required # strict gate (fails on missing config, dupes, skips or bad traces)
 *
 * Never prints API keys or raw response bodies.
 */
import { pathToFileURL } from "node:url";

export function parseSseAndReassembleTools(rawText) {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  let doneCount = 0;
  let finishReason = null;
  let sawError = false;
  let usage = null;
  const toolCalls = new Map();

  for (const block of blocks) {
    const dataLines = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => {
        const rest = line.slice(5);
        return rest.startsWith(" ") ? rest.slice(1) : rest;
      });
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n").trim();
    if (data === "[DONE]") {
      doneCount += 1;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      sawError = true;
      continue;
    }
    if (parsed && parsed.error) {
      sawError = true;
      continue;
    }
    if (parsed && parsed.usage) {
      usage = parsed.usage;
    } else if (parsed && parsed.x_groq && parsed.x_groq.usage) {
      usage = parsed.x_groq.usage;
    }
    const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null;
    if (!choice) continue;
    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }
    const deltas = choice.delta?.tool_calls;
    if (Array.isArray(deltas)) {
      for (const tc of deltas) {
        const index = Number.isInteger(tc.index) ? tc.index : 0;
        const current = toolCalls.get(index) ?? {
          index,
          id: "",
          name: "",
          arguments: "",
        };
        if (typeof tc.id === "string" && tc.id) current.id = tc.id;
        if (typeof tc.function?.name === "string") {
          current.name += tc.function.name;
        }
        if (typeof tc.function?.arguments === "string") {
          current.arguments += tc.function.arguments;
        }
        toolCalls.set(index, current);
      }
    }
  }

  return {
    doneCount,
    finishReason,
    sawError,
    usage,
    toolCalls: Array.from(toolCalls.values()).sort((a, b) => a.index - b.index),
  };
}

export function validateStreamToolResult(rawText) {
  const parsed = parseSseAndReassembleTools(rawText);
  const errors = [];
  if (parsed.sawError) errors.push("Stream contained an error frame.");
  if (parsed.doneCount !== 1) {
    errors.push(`Expected exactly 1 [DONE] marker, saw ${parsed.doneCount}.`);
  }
  if (parsed.finishReason !== "tool_calls") {
    errors.push(
      `Expected finish_reason="tool_calls", got "${parsed.finishReason ?? "null"}".`,
    );
  }
  const ping = parsed.toolCalls.find((tc) => tc.name === "ping_status");
  if (!ping) {
    errors.push('Missing reassembled tool call "ping_status".');
  } else {
    try {
      const args = JSON.parse(ping.arguments);
      if (args?.target !== "demo") {
        errors.push(`Expected ping_status target="demo", got "${String(args?.target)}".`);
      }
    } catch {
      errors.push("ping_status tool call arguments were not valid JSON.");
    }
  }
  return { ok: errors.length === 0, errors, parsed };
}

export async function pollTrace(controlUrl, requestId, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxAttempts = options.maxAttempts ?? 12;
  const initialDelayMs = options.initialDelayMs ?? 150;
  const deadlineMs = Date.now() + (options.deadlineMs ?? 10_000);
  const url = `${controlUrl.replace(/\/+$/, "")}/api/requests/${encodeURIComponent(requestId)}`;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await fetchImpl(url);
    if (res.status === 200) {
      const body = await res.json();
      return { ok: true, trace: body?.trace ?? null, attempts: attempt };
    }
    if (res.status !== 404) {
      return {
        ok: false,
        reason: `Unexpected control-plane HTTP ${res.status}`,
        attempts: attempt,
      };
    }
    const waitMs = Math.min(1000, initialDelayMs * 2 ** (attempt - 1));
    if (Date.now() + waitMs > deadlineMs) break;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return { ok: false, reason: `Trace ${requestId} remained 404 past deadline.` };
}

export function validatePersistedTrace(trace, expected) {
  const errors = [];
  if (!trace) {
    return { ok: false, errors: ["Trace record missing."] };
  }
  if (trace.id !== expected.requestId) {
    errors.push(`Expected trace id ${expected.requestId}, got ${trace.id}.`);
  }
  if (trace.gatewayStatus !== "delivered") {
    errors.push(`Expected gatewayStatus="delivered", got ${trace.gatewayStatus}.`);
  }
  if (trace.finalProvider !== expected.provider) {
    errors.push(
      `Expected provider="${expected.provider}", got "${String(trace.finalProvider)}".`,
    );
  }
  if (expected.model && trace.model !== expected.model) {
    errors.push(`Expected model="${expected.model}", got "${String(trace.model)}".`);
  }
  const serialized = JSON.stringify(trace);
  if (expected.forbiddenSnippet && serialized.includes(expected.forbiddenSnippet)) {
    errors.push("Raw prompt content leaked into persisted trace.");
  }
  return { ok: errors.length === 0, errors };
}

export async function runSmokeSuite(env = process.env, argv = process.argv.slice(2)) {
  const required = argv.includes("--required");
  const gatewayUrl = env.VEYRA_GATEWAY_URL?.trim();
  const controlUrl = env.VEYRA_CONTROL_PLANE_URL?.trim();
  const apiKey = env.VEYRA_TEST_API_KEY?.trim();
  const openAiModel = env.OPENAI_MODEL?.trim();
  const groqModel = env.GROQ_MODEL?.trim();

  const configured = [
    openAiModel ? { provider: "openai", model: openAiModel } : null,
    groqModel ? { provider: "groq", model: groqModel } : null,
  ].filter(Boolean);

  if (required) {
    const missing = [];
    if (!gatewayUrl) missing.push("VEYRA_GATEWAY_URL");
    if (!controlUrl) missing.push("VEYRA_CONTROL_PLANE_URL");
    if (!apiKey) missing.push("VEYRA_TEST_API_KEY");
    if (!openAiModel) missing.push("OPENAI_MODEL");
    if (!groqModel) missing.push("GROQ_MODEL");
    if (missing.length > 0) {
      console.error(`REQUIRED SMOKE GATE FAILED: missing ${missing.join(", ")}`);
      return 1;
    }
    if (openAiModel === groqModel) {
      console.error("REQUIRED SMOKE GATE FAILED: OPENAI_MODEL and GROQ_MODEL must be distinct.");
      return 1;
    }
  } else if (!gatewayUrl || !apiKey || configured.length === 0) {
    console.log(
      "SKIPPED real-provider smoke tests: set VEYRA_GATEWAY_URL, VEYRA_TEST_API_KEY, and OPENAI_MODEL/GROQ_MODEL (use --required to enforce).",
    );
    return 0;
  }

  const seenRequestIds = new Set();
  let exitCode = 0;

  for (const entry of configured) {
    const sentinelPrompt = `VEYRA_SYNTHETIC_PING_${entry.provider}_DO_NOT_LOG`;

    // 1. Nonstreaming chat
    const nsRes = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: entry.model,
        max_tokens: 32,
        messages: [
          { role: "user", content: `${sentinelPrompt} Reply with the word ok.` },
        ],
      }),
    });
    const nsReqId = nsRes.headers.get("x-request-id");
    if (!nsRes.ok || !nsReqId || seenRequestIds.has(nsReqId)) {
      console.error(`[${entry.provider}] nonstream FAILED status=${nsRes.status} requestId=${nsReqId ?? "none"}`);
      exitCode = 1;
      continue;
    }
    seenRequestIds.add(nsReqId);
    const nsBody = await nsRes.json();
    const nsContent = nsBody?.choices?.[0]?.message?.content;
    if (typeof nsContent !== "string" || nsContent.trim().length === 0) {
      console.error(`[${entry.provider}] nonstream FAILED empty assistant content`);
      exitCode = 1;
      continue;
    }
    console.log(
      `[${entry.provider}] nonstream OK requestId=${nsReqId} usage=${nsBody?.usage ? "reported" : "pending"}`,
    );

    // 2. Streaming tool call
    const stRes = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: entry.model,
        stream: true,
        max_tokens: 64,
        tools: [
          {
            type: "function",
            function: {
              name: "ping_status",
              description: "Check synthetic status",
              parameters: {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
              },
            },
          },
        ],
        tool_choice: "auto",
        messages: [
          { role: "user", content: `${sentinelPrompt} Call ping_status with target=demo.` },
        ],
      }),
    });
    const stReqId = stRes.headers.get("x-request-id");
    if (!stRes.ok || !stReqId || seenRequestIds.has(stReqId)) {
      console.error(`[${entry.provider}] stream FAILED status=${stRes.status} requestId=${stReqId ?? "none"}`);
      exitCode = 1;
      continue;
    }
    seenRequestIds.add(stReqId);
    const streamText = await stRes.text();
    const streamCheck = validateStreamToolResult(streamText);
    if (!streamCheck.ok) {
      console.error(
        `[${entry.provider}] stream FAILED requestId=${stReqId} errors=${streamCheck.errors.join("; ")}`,
      );
      exitCode = 1;
      continue;
    }
    console.log(
      `[${entry.provider}] stream OK requestId=${stReqId} usage=${streamCheck.parsed.usage ? "reported" : "pending"}`,
    );

    // 3. Correlate BOTH request IDs in control-plane trace API
    if (controlUrl) {
      for (const reqId of [nsReqId, stReqId]) {
        const polled = await pollTrace(controlUrl, reqId);
        if (!polled.ok) {
          console.error(`[${entry.provider}] trace FAILED requestId=${reqId} reason=${polled.reason}`);
          exitCode = 1;
          continue;
        }
        const traceCheck = validatePersistedTrace(polled.trace, {
          requestId: reqId,
          provider: entry.provider,
          model: entry.model,
          forbiddenSnippet: sentinelPrompt,
        });
        if (!traceCheck.ok) {
          console.error(
            `[${entry.provider}] trace FAILED requestId=${reqId} errors=${traceCheck.errors.join("; ")}`,
          );
          exitCode = 1;
        } else {
          console.log(`[${entry.provider}] trace OK requestId=${reqId}`);
        }
      }
    }
  }

  return exitCode;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const code = await runSmokeSuite();
  process.exit(code);
}
