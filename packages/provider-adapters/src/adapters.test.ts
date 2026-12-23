import { describe, expect, it } from "vitest";
import {
  IncrementalSseParser,
  StreamAccumulator,
  normalizeUpstreamError,
} from "./index.js";

describe("provider-adapters SSE parser", () => {
  it("handles fragmented multi-byte UTF-8 Hindi text across arbitrary byte boundaries", () => {
    const parser = new IncrementalSseParser();
    const raw =
      'data: {"choices":[{"delta":{"content":"नमस्ते ₹349"}}]}\n\n' +
      "data: [DONE]\n\n";
    const bytes = new TextEncoder().encode(raw);

    const events = [];
    // Push 1 byte at a time to stress-test UTF-8 stream decoding.
    for (let i = 0; i < bytes.length; i += 1) {
      events.push(...parser.push(bytes.slice(i, i + 1)));
    }
    events.push(...parser.flush());

    expect(events).toHaveLength(2);
    expect(events[0]?.isDone).toBe(false);
    const parsed = JSON.parse(events[0]?.data ?? "{}") as {
      choices: Array<{ delta: { content: string } }>;
    };
    expect(parsed.choices[0]?.delta.content).toBe("नमस्ते ₹349");
    expect(events[1]?.isDone).toBe(true);
  });

  it("reassembles interleaved tool call deltas and extracts Groq x_groq.usage", () => {
    const acc = new StreamAccumulator(1000);
    acc.recordEvent(
      {
        isDone: false,
        data: JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_a",
                    function: { name: "check_elig", arguments: '{"ord' },
                  },
                  {
                    index: 1,
                    id: "call_b",
                    function: { name: "get_policy", arguments: '{"id":' },
                  },
                ],
              },
            },
          ],
        }),
      },
      1050,
    );
    acc.recordEvent(
      {
        isDone: false,
        data: JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { name: "ibility", arguments: '":"ORD-1"}' },
                  },
                  {
                    index: 1,
                    function: { arguments: '"P-7"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      },
      1120,
    );
    acc.recordEvent(
      {
        isDone: false,
        data: JSON.stringify({
          choices: [],
          x_groq: {
            usage: {
              prompt_tokens: 42,
              completion_tokens: 18,
              total_tokens: 60,
            },
          },
        }),
      },
      1140,
    );
    acc.recordEvent({ isDone: true, data: "[DONE]" }, 1141);

    const summary = acc.getSummary();
    expect(summary.timeToFirstTokenMs).toBe(50);
    expect(summary.finishReason).toBe("tool_calls");
    expect(summary.sawDone).toBe(true);
    expect(summary.usage).toEqual({
      promptTokens: 42,
      completionTokens: 18,
      totalTokens: 60,
    });
    expect(summary.toolCallFragments).toEqual([
      {
        index: 0,
        id: "call_a",
        name: "check_eligibility",
        arguments: '{"ord":"ORD-1"}',
      },
      {
        index: 1,
        id: "call_b",
        name: "get_policy",
        arguments: '{"id":"P-7"}',
      },
    ]);
  });

  it("normalizes upstream errors without leaking raw bodies", () => {
    const authErr = normalizeUpstreamError(401, "openai");
    expect(authErr.statusCode).toBe(502);
    expect(authErr.errorCode).toBe("provider_auth_error");

    const rateErr = normalizeUpstreamError(429, "groq");
    expect(rateErr.statusCode).toBe(429);
    expect(rateErr.errorCode).toBe("provider_rate_limited");
  });
});
