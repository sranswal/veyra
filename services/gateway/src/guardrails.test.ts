import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TraceEventV2 } from "@veyra/contracts";
import type { AuthenticatedKeyRecord } from "@veyra/db";
import { createOpenAiAdapter } from "@veyra/provider-adapters";
import { createMemoryBudgetLedger, type PriceRevision } from "./accounting.js";
import type { Clock } from "./clock.js";
import { createMemoryEvalTeamProvisioner } from "./evalTeams.js";
import { checkBlockedTopics } from "./policy.js";
import { createMemoryRateLimiter } from "./rateLimiter.js";
import { redactPayload, sanitizeDiagnostic } from "./redact.js";
import { parseResponseFormat, BoundedSchemaRegistry, validateJsonOutput } from "./schemaGuard.js";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

function createFakeClock(startMs = Date.UTC(2026, 11, 15, 12, 0, 0)): Clock {
  let now = startMs;
  return {
    now: () => now,
    random: () => 0.1,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  };
}

const PRICES: PriceRevision[] = [
  {
    id: "pr_o_03c",
    provider: "openai",
    model: "gpt-03c",
    promptMicroInrPer1k: 1000,
    completionMicroInrPer1k: 1000,
    fxRevision: "fx-2026-12-01",
  },
];

const REFUND_SCHEMA = {
  type: "json_schema" as const,
  json_schema: {
    name: "refund_decision",
    strict: true,
    schema: {
      type: "object",
      title: "Refund decision",
      description: "Call customer at 9876543210 if escalated",
      properties: {
        eligible: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["eligible", "reason"],
      additionalProperties: false,
    },
  },
};

describe("03C policy unit tests", () => {
  it("normalizes Unicode, Hindi/Devanagari phrases, punctuation, split parts, and treats regex metacharacters literally", () => {
    // Hindi literal phrase
    expect(
      checkBlockedTopics(
        { messages: [{ role: "user", content: "कृपया अवैध जुआ खेलने के टिप्स दें।" }] },
        ["अवैध जुआ"],
      ).allowed,
    ).toBe(false);

    // Benign near-match must be allowed (literal word boundary)
    expect(
      checkBlockedTopics(
        { messages: [{ role: "user", content: "This is a much better design." }] },
        ["bet"],
      ).allowed,
    ).toBe(true);

    // Case + punctuation + NFKC fullwidth normalization
    expect(
      checkBlockedTopics(
        { messages: [{ role: "user", content: "INSIDER—TRADING tips please" }] },
        ["insider trading"],
      ).allowed,
    ).toBe(false);

    // Regex metacharacters treated literally (no crash or wildcard match)
    expect(
      checkBlockedTopics(
        { messages: [{ role: "user", content: "normal hello world" }] },
        [".*", "(a+)+", "[a-z]+"],
      ).allowed,
    ).toBe(true);
    expect(
      checkBlockedTopics(
        { messages: [{ role: "user", content: "literal .* token" }] },
        [".*"],
      ).allowed,
    ).toBe(true); // punctuation stripped -> empty phrase ignored safely

    // Phrase split across adjacent multipart text parts
    expect(
      checkBlockedTopics(
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "tell me about crypto" },
                { type: "text", text: "pump schemes" },
              ],
            },
          ],
        },
        ["crypto pump"],
      ).allowed,
    ).toBe(false);
  });
});

describe("03C PII redaction & schema bounds unit tests", () => {
  it("redacts phone, email, PAN, Aadhaar, and Devanagari digits in tool args, tool results, and schema annotations while preserving valid JSON and tool identity", () => {
    const payload = {
      model: "gpt-03c",
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "lookup_customer",
                arguments: JSON.stringify({
                  phone: "९८७६५४३२१०",
                  email: "alice@example.org",
                  pan: "ABCDE1234F",
                  aadhaar: "१२३४ ५६७८ ९०१२",
                }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: "Contact 9876543210 or bob@example.net",
        },
      ],
      response_format: REFUND_SCHEMA,
    };

    const { redacted, counts } = redactPayload(payload);
    expect(counts.phone).toBeGreaterThanOrEqual(2);
    expect(counts.email).toBe(2);
    expect(counts.pan).toBe(1);
    expect(counts.aadhaar).toBe(1);

    // Tool identity preserved and arguments remain valid JSON!
    const call = redacted.messages[0]?.tool_calls?.[0];
    expect(call).toBeDefined();
    if (!call) return;
    expect(call.function.name).toBe("lookup_customer");
    const parsedArgs = JSON.parse(call.function.arguments) as Record<string, string>;
    expect(parsedArgs.phone).toBe("[REDACTED_PHONE]");
    expect(parsedArgs.email).toBe("[REDACTED_EMAIL]");
    expect(parsedArgs.pan).toBe("[REDACTED_PAN]");
    expect(parsedArgs.aadhaar).toBe("[REDACTED_AADHAAR]");

    // Schema annotation redacted while schema keys remain intact!
    expect(redacted.response_format.json_schema.schema.description).toBe(
      "Call customer at [REDACTED_PHONE] if escalated",
    );
    expect(redacted.response_format.json_schema.schema.properties).toBeDefined();

    // Diagnostic sanitizer redacts PII too
    expect(sanitizeDiagnostic("bad value 9876543210 alice@example.org")).toBe(
      "bad value [REDACTED_PHONE] [REDACTED_EMAIL]",
    );
  });

  it("rejects oversized schemas, external $ref, unsafe regex patterns, and incompatible tools+json_schema", () => {
    expect(parseResponseFormat(REFUND_SCHEMA, true).kind).toBe("invalid");
    expect(
      parseResponseFormat(
        {
          type: "json_schema",
          json_schema: { name: "r", schema: { $ref: "https://evil.invalid/s" } },
        },
        false,
      ).kind,
    ).toBe("invalid");
    expect(
      parseResponseFormat(
        {
          type: "json_schema",
          json_schema: {
            name: "p",
            schema: { type: "string", pattern: "(a+)+$" },
          },
        },
        false,
      ).kind,
    ).toBe("invalid");

    const hugeProps: Record<string, unknown> = {};
    for (let i = 0; i < 400; i += 1) {
      hugeProps[`field_${i}`] = { type: "string", description: "x".repeat(60) };
    }
    expect(
      parseResponseFormat(
        {
          type: "json_schema",
          json_schema: { name: "big", schema: { type: "object", properties: hugeProps } },
        },
        false,
      ).kind,
    ).toBe("invalid");

    const reg = new BoundedSchemaRegistry();
    const parsed = parseResponseFormat(REFUND_SCHEMA, false);
    expect(parsed.kind).toBe("json_schema");
    if (parsed.kind !== "json_schema") return;
    const compiled = reg.compile(parsed.spec, parsed.cacheKey);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const bad = validateJsonOutput('{"eligible":"yes","phone":"9876543210"}', compiled.validator);
    expect(bad.valid).toBe(false);
    if (!bad.valid) {
      // Never leak raw model value or phone number in diagnostics!
      expect(bad.diagnostics.join(" ")).not.toContain("9876543210");
      expect(bad.diagnostics.join(" ")).not.toContain("yes");
    }
  });
});

describe("03C end-to-end blocked topics, Ajv validation, single repair, and streaming buffering", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  const listen = (handler: (req: IncomingMessage, res: ServerResponse) => void) =>
    new Promise<number>((resolve) => {
      const srv = createServer(handler);
      srv.listen(0, "127.0.0.1", () => {
        closers.push(() => new Promise<void>((r) => srv.close(() => r())));
        resolve((srv.address() as AddressInfo).port);
      });
    });

  it("handles blocked topic 403, valid first pass, single repair, twice invalid 502, refusal no-repair, tight repair budget 429, and SSE buffering", async () => {
    let calls = 0;
    const bodiesSeen: string[] = [];
    const queue: Array<
      | { kind: "json"; content: string; refusal?: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } }
      | { kind: "sse"; chunks: string[]; truncate?: boolean }
    > = [];

    const port = await listen((req, res) => {
      calls += 1;
      let raw = "";
      req.on("data", (c: Buffer) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        bodiesSeen.push(raw);
        const item = queue.shift();
        if (!item) {
          res.writeHead(500);
          res.end();
          return;
        }
        if (item.kind === "json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl_${calls}`,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: item.refusal ? null : item.content,
                    ...(item.refusal ? { refusal: item.refusal } : {}),
                  },
                  finish_reason: item.refusal ? "content_filter" : "stop",
                },
              ],
              usage: item.usage ?? {
                prompt_tokens: 20,
                completion_tokens: 10,
                total_tokens: 30,
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of item.chunks) {
          res.write(`data: ${chunk}\n\n`);
        }
        if (!item.truncate) {
          res.write(
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":15,"completion_tokens":10,"total_tokens":25}}\n\n',
          );
          res.write("data: [DONE]\n\n");
        }
        res.end();
      });
    });

    const clock = createFakeClock();
    const identities = new Map<string, AuthenticatedKeyRecord>();
    const ledger = createMemoryBudgetLedger(clock, PRICES);
    const rateLimiter = createMemoryRateLimiter(clock);
    const events: TraceEventV2[] = [];
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 64,
      publisher: {
        publish: (ev) => {
          events.push(ev as TraceEventV2);
          return Promise.resolve();
        },
      },
    });

    const app = buildGatewayServer({
      authenticator: { authenticate: (k) => Promise.resolve(identities.get(k) ?? null) },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "sk", baseUrl: `http://127.0.0.1:${port}/v1` }),
      },
      traceBuffer,
      rateLimiter,
      budgetLedger: ledger,
      evalTeamProvisioner: createMemoryEvalTeamProvisioner({
        clock,
        pepper: "0123456789abcdef0123456789abcdef",
        allowedModels: [{ provider: "openai", model: "gpt-03c" }],
        registerIdentity: (rawKey, id) => {
          identities.set(rawKey, id);
        },
      }),
      clock,
      evalEnabled: true,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());

    // Team A: blocked_topics=["gambling"], rpm=10, generous budget
    const tARes = await app.inject({
      method: "POST",
      url: "/api/eval/team",
      payload: { rpm: 10, budget_inr: 1, blocked_topics: ["gambling"] },
    });
    const keyA = tARes.json<{ api_key: string }>().api_key;
    const teamAId = identities.get(keyA)?.teamId ?? "";
    expect(teamAId).not.toBe("");

    // 1. Blocked topic returns 403, ZERO upstream calls, ZERO cost, sanitized trace!
    const blockedRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${keyA}` },
      payload: {
        model: "auto",
        messages: [{ role: "user", content: "best gambling strategy?" }],
      },
    });
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.json<{ error: { code: string } }>().error.code).toBe("blocked_topic_policy");
    expect(blockedRes.body).not.toContain("gambling");
    expect(calls).toBe(0);

    // 2. Invalid JSON -> automatic single repair -> valid JSON! (1 RPM charge, 2 billable attempts!)
    queue.push({ kind: "json", content: "not json at all secret_9876543210" });
    queue.push({ kind: "json", content: '{"eligible":true,"reason":"Damaged item"}' });
    const repairedRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${keyA}` },
      payload: {
        model: "auto",
        max_tokens: 50,
        messages: [{ role: "user", content: "Call 9876543210 about order 1" }],
        response_format: REFUND_SCHEMA,
      },
    });
    expect(repairedRes.statusCode).toBe(200);
    expect(calls).toBe(2);
    expect(bodiesSeen[0]).not.toContain("9876543210");
    expect(bodiesSeen[1]).not.toContain("9876543210");
    expect(bodiesSeen[1]).not.toContain('"tools"');
    expect((await ledger.getSummary(teamAId)).spentTokens).toBe(60); // 30 + 30!

    // 3. Twice invalid -> sanitized 502 without leaking invalid model output!
    queue.push({ kind: "json", content: '{"eligible":"bad_raw_secret"}' });
    queue.push({ kind: "json", content: '{"eligible":"still_bad_secret"}' });
    const twiceBad = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${keyA}` },
      payload: {
        model: "auto",
        max_tokens: 50,
        messages: [{ role: "user", content: "check" }],
        response_format: REFUND_SCHEMA,
      },
    });
    expect(twiceBad.statusCode).toBe(502);
    expect(twiceBad.json<{ error: { code: string } }>().error.code).toBe("schema_validation_failed");
    expect(twiceBad.body).not.toContain("bad_raw_secret");
    expect(twiceBad.body).not.toContain("still_bad_secret");
    expect(calls).toBe(4);

    // 4. Refusal must NOT trigger repair!
    queue.push({ kind: "json", content: "", refusal: "I cannot assist with that." });
    const refusalRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${keyA}` },
      payload: {
        model: "auto",
        max_tokens: 50,
        messages: [{ role: "user", content: "check" }],
        response_format: REFUND_SCHEMA,
      },
    });
    expect(refusalRes.statusCode).toBe(200);
    expect(calls).toBe(5);

    // 5. Streaming json_schema buffers invalid first stream, repairs, and emits ONLY validated SSE!
    const gwPort = (app.server.address() as AddressInfo).port;
    queue.push({
      kind: "sse",
      chunks: ['{"choices":[{"index":0,"delta":{"content":"BAD_UNVALIDATED_LEAK"}}]}'],
    });
    queue.push({
      kind: "json",
      content: '{"eligible":false,"reason":"Outside 7-day window"}',
    });
    const sseRes = await fetch(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${keyA}`,
      },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        max_tokens: 50,
        messages: [{ role: "user", content: "refund?" }],
        response_format: REFUND_SCHEMA,
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).not.toContain("BAD_UNVALIDATED_LEAK");
    expect(sseText).toContain("Outside 7-day window");
    expect((sseText.match(/data: \[DONE\]/g) ?? []).length).toBe(1);

    // 6. Tight budget blocks repair dispatch (429) while keeping first attempt charged!
    const tightKey = "vy_tight_repair_team_key";
    identities.set(tightKey, {
      keyId: "kt_repair",
      teamId: "team_tight_repair",
      teamSlug: "tight-repair",
      teamName: "Tight Repair",
      environment: "sandbox",
      defaultProvider: "openai",
      defaultModel: "gpt-03c",
      rpmLimit: 5,
      // Conservative estimate for 1 call with max_tokens=20 is ~40-50 micro-INR; allow 1 call, block 2nd!
      budgetMicroInr: 70,
      allowedModels: [{ provider: "openai", model: "gpt-03c" }],
    });
    queue.push({
      kind: "json",
      content: "invalid",
      usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
    });
    const callsBeforeTight = calls;
    const tightRes = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${tightKey}` },
      payload: {
        model: "auto",
        max_tokens: 20,
        messages: [{ role: "user", content: "hi" }],
        response_format: REFUND_SCHEMA,
      },
    });
    expect(tightRes.statusCode).toBe(429);
    expect(tightRes.json<{ error: { code: string } }>().error.code).toBe("inr_budget_exceeded");
    expect(calls).toBe(callsBeforeTight + 1); // Repair was NOT dispatched!
    expect((await ledger.getSummary("team_tight_repair")).spentTokens).toBe(40);

    await traceBuffer.flush();
    expect(events[0]?.policyDecision).toBe("blocked_topic");
    expect(events[1]?.schemaValidationStatus).toBe("invalid_repaired");
    expect(events[1]?.repairAttempted).toBe(true);
    expect(events[1]?.attempts.map((a) => a.attemptKind)).toEqual(["primary", "repair"]);
    expect(events[2]?.schemaValidationStatus).toBe("invalid_failed");
    expect(events[3]?.schemaValidationStatus).toBe("refused");
    expect(events[4]?.schemaValidationStatus).toBe("invalid_repaired");
  });
});
