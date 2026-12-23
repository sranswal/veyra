import { describe, expect, it } from "vitest";
import {
  pollTrace,
  runSmokeSuite,
  validatePersistedTrace,
  validateStreamToolResult,
} from "./real-providers.mjs";

describe("02.1 smoke verification gate negative cases", () => {
  it("fails required mode when env configuration is missing or models are duplicated", async () => {
    expect(await runSmokeSuite({}, ["--required"])).toBe(1);
    expect(
      await runSmokeSuite(
        {
          VEYRA_GATEWAY_URL: "http://127.0.0.1:3001",
          VEYRA_CONTROL_PLANE_URL: "http://127.0.0.1:3002",
          VEYRA_TEST_API_KEY: "vy_fake",
          OPENAI_MODEL: "same-model",
          GROQ_MODEL: "same-model",
        },
        ["--required"],
      ),
    ).toBe(1);
  });

  it("rejects missing [DONE] and malformed tool arguments in SSE streams", () => {
    const missingDone = validateStreamToolResult(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ping_status","arguments":"{\\"target\\":\\"demo\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    );
    expect(missingDone.ok).toBe(false);
    expect(missingDone.errors.join(" ")).toContain("[DONE]");

    const badArgs = validateStreamToolResult(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ping_status","arguments":"{not-json"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
    );
    expect(badArgs.ok).toBe(false);
    expect(badArgs.errors.join(" ")).toContain("valid JSON");

    const good = validateStreamToolResult(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ping_","arguments":"{\\"tar"}}]}}]}\n\n' +
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"status","arguments":"get\\":\\"demo\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
        "data: [DONE]\n\n",
    );
    expect(good.ok).toBe(true);
  });

  it("rejects persistent 404, wrong provider and raw content leak in trace polling", async () => {
    const always404 = await pollTrace("http://127.0.0.1:3002", "req_missing", {
      maxAttempts: 2,
      initialDelayMs: 1,
      deadlineMs: 50,
      fetchImpl: () => Promise.resolve(new Response(null, { status: 404 })),
    });
    expect(always404.ok).toBe(false);

    const wrongProvider = validatePersistedTrace(
      {
        id: "req_1",
        gatewayStatus: "delivered",
        finalProvider: "groq",
        model: "m1",
      },
      { requestId: "req_1", provider: "openai", model: "m1" },
    );
    expect(wrongProvider.ok).toBe(false);

    const leaked = validatePersistedTrace(
      {
        id: "req_1",
        gatewayStatus: "delivered",
        finalProvider: "openai",
        model: "m1",
        note: "SENTINEL_RAW_PROMPT",
      },
      {
        requestId: "req_1",
        provider: "openai",
        model: "m1",
        forbiddenSnippet: "SENTINEL_RAW_PROMPT",
      },
    );
    expect(leaked.ok).toBe(false);
  });
});
