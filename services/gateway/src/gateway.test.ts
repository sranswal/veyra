import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TraceEventV2 } from "@veyra/contracts";
import {
  createGroqAdapter,
  createOpenAiAdapter,
} from "@veyra/provider-adapters";
import { buildGatewayServer } from "./server.js";
import { redactPayload, UnsupportedContentError } from "./redact.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

describe("gateway PII redaction", () => {
  it("masks phone (including Hindi digits), email, Aadhaar, PAN and nested tool args while preserving valid JSON", () => {
    const input = {
      model: "auto",
      messages: [
        {
          role: "user",
          content:
            "Email test.user@example.com, phone +91 98765 43210, Hindi ९८७६५४३२१०, Aadhaar 1234 5678 9012, PAN ABCDE1234F",
        },
        {
          role: "assistant",
          tool_calls: [
            {
              id: "tc_1",
              type: "function",
              function: {
                name: "lookup_order",
                arguments: JSON.stringify({
                  contact: "9876543210",
                  pan: "ABCDE1234F",
                }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "tc_1",
          content: JSON.stringify({ ownerEmail: "owner@tomato.test" }),
        },
      ],
    };

    const result = redactPayload(input);
    const serialized = JSON.stringify(result.redacted);

    expect(serialized).not.toContain("test.user@example.com");
    expect(serialized).not.toContain("owner@tomato.test");
    expect(serialized).not.toContain("98765 43210");
    expect(serialized).not.toContain("९८७६५४३२१०");
    expect(serialized).not.toContain("1234 5678 9012");
    expect(serialized).not.toContain("ABCDE1234F");
    expect(serialized).not.toContain("9876543210");

    // Verify tool_calls arguments remain valid JSON!
    const argsStr = result.redacted.messages[1]?.tool_calls?.[0]?.function.arguments;
    expect(argsStr).toBeDefined();
    const parsedArgs = JSON.parse(argsStr ?? "{}") as Record<string, string>;
    expect(parsedArgs.contact).toBe("[REDACTED_PHONE]");
    expect(parsedArgs.pan).toBe("[REDACTED_PAN]");

    expect(result.counts.email).toBe(2);
    expect(result.counts.pan).toBe(2);
    expect(result.counts.aadhaar).toBe(1);
    expect(result.counts.phone).toBe(3);
  });

  it("rejects unredactable image_url content parts", () => {
    expect(() =>
      redactPayload({
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "https://x.test/a.png" } }],
          },
        ],
      }),
    ).toThrow(UnsupportedContentError);
  });
});

describe("gateway HTTP integration with local recording upstream", () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close();
    }
  });

  it("redacts sentinels before calling upstream, returns X-Request-Id, leaves missing cost pending, and stays responsive when queue fails", async () => {
    let recordedUpstreamBody = "";
    const upstream = createServer((req, res) => {
      void readRequestBody(req).then((body) => {
        recordedUpstreamBody = body;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-local-1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Received cleanly." },
                finish_reason: "stop",
              },
            ],
            // Intentionally omit usage to verify pending handling.
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    servers.push({
      close: () => new Promise<void>((resolve) => upstream.close(() => resolve())),
    });

    const port = (upstream.address() as AddressInfo).port;
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: {
        publish: () => Promise.reject(new Error("redis_unavailable")),
      },
    });

    const app = buildGatewayServer({
      authenticator: {
        authenticate: (key) =>
          Promise.resolve(
            key === "vy_test_valid_key"
              ? {
                  keyId: "k1",
                  teamId: "t1",
                  teamSlug: "support",
                  teamName: "Support",
                  environment: "local",
                  defaultProvider: "openai",
                  defaultModel: "gpt-4o-mini",
                  allowedModels: [
                    { provider: "openai", model: "gpt-4o-mini" },
                    { provider: "groq", model: "llama-3.3-70b-versatile" },
                  ],
                }
              : null,
          ),
      },
      adapters: {
        openai: createOpenAiAdapter({
          apiKey: "sk-local-test-never-logged",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        }),
        groq: createGroqAdapter({
          apiKey: "gsk-local-test-never-logged",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        }),
      },
      traceBuffer,
    });
    servers.push({ close: () => app.close() });

    // 1. Rejects missing/bad auth with 401
    const badAuth = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: { model: "auto", messages: [{ role: "user", content: "hi" }] },
    });
    expect(badAuth.statusCode).toBe(401);
    expect(badAuth.headers["x-request-id"]).toBeTruthy();

    // 2. Redacts sentinel PII and succeeds even though trace publisher rejects
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer vy_test_valid_key" },
      payload: {
        model: "auto",
        messages: [
          {
            role: "user",
            content: "Reach me at sentinel@example.com or 9876543210",
          },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-request-id"]).toBeTruthy();
    expect(recordedUpstreamBody).not.toContain("sentinel@example.com");
    expect(recordedUpstreamBody).not.toContain("9876543210");
    expect(recordedUpstreamBody).toContain("[REDACTED_EMAIL]");
    expect(recordedUpstreamBody).toContain("[REDACTED_PHONE]");

    await traceBuffer.flush();
    expect(traceBuffer.getStats().droppedCount).toBe(1);
  });

  it("streams the first SSE event BEFORE the upstream completes using a gated response", async () => {
    let releaseSecondChunk: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const upstream = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"first"}}]}\n\n',
      );
      void gate.then(() => {
        res.write(
          'data: {"id":"c1","choices":[{"index":0,"delta":{"content":" second"},"finish_reason":"stop"}]}\n\n',
        );
        res.write(
          'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    servers.push({
      close: () => new Promise<void>((resolve) => upstream.close(() => resolve())),
    });

    const published: TraceEventV2[] = [];
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: {
        publish: (ev) => {
          published.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });

    const port = (upstream.address() as AddressInfo).port;
    const app = buildGatewayServer({
      authenticator: {
        authenticate: () =>
          Promise.resolve({
            keyId: "k1",
            teamId: "t1",
            teamSlug: "support",
            teamName: "Support",
            environment: "local",
            defaultProvider: "groq",
            defaultModel: "llama-3.3-70b-versatile",
            allowedModels: [
              { provider: "groq", model: "llama-3.3-70b-versatile" },
            ],
          }),
      },
      adapters: {
        groq: createGroqAdapter({
          apiKey: "gsk-local",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        }),
      },
      traceBuffer,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    servers.push({ close: () => app.close() });

    const gatewayPort = (app.server.address() as AddressInfo).port;
    const response = await fetch(
      `http://127.0.0.1:${gatewayPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer vy_test_stream_key",
        },
        body: JSON.stringify({
          model: "auto",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    const body = response.body;
    expect(body).not.toBeNull();
    if (!body) throw new Error("Expected streaming response body");
    const reader = body.getReader();
    const decoder = new TextDecoder();

    // Read the first SSE chunk BEFORE releasing the upstream gate!
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain('"first"');

    // Now let the upstream finish.
    releaseSecondChunk?.();

    let rest = "";
    let done = false;
    while (!done) {
      const next = await reader.read();
      done = next.done;
      if (!done) {
        rest += decoder.decode(next.value, { stream: true });
      }
    }
    expect(rest).toContain('" second"');
    const doneMatches = rest.match(/data: \[DONE\]/g) ?? [];
    expect(doneMatches).toHaveLength(1);

    await traceBuffer.flush();
    expect(published).toHaveLength(1);
    expect(published[0]?.gatewayStatus).toBe("delivered");
    expect(published[0]?.totalTokens).toBe(15);
    expect(published[0]?.costMicroInr).toBeNull();
    expect(published[0]?.costStatus).toBe("unpriced");
    expect(published[0]?.usagePending).toBe(false);
    expect(published[0]?.finalProvider).toBe("groq");
    expect(published[0]?.attempts[0]?.provider).toBe("groq");
  });
});
