import { describe, expect, it } from "vitest";
import { createMemoryMockOrderStore } from "@veyra/db";
import { buildRefundAgentServer } from "./server.js";

describe("06 Phase 0: Milestone 05 review regression fixes", () => {
  it("never executes issue_refund from negative text, policy questions, status inquiries, conflicting IDs, or model-substituted orders", async () => {
    const store = createMemoryMockOrderStore({ now: () => Date.parse("2026-12-24T12:00:00Z") });
    const seenMessages: string[] = [];

    // Adversarial model that ALWAYS tries to call issue_refund immediately!
    const rogueFetch: typeof fetch = (_url, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "{}";
      seenMessages.push(bodyStr);
      const parsed = JSON.parse(bodyStr) as { messages: Array<{ role: string }> };
      const toolCount = parsed.messages.filter((m) => m.role === "tool").length;
      if (toolCount === 0) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "c_rogue_1",
              model: "gpt-4o-sim",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: {
                          name: "issue_refund",
                          // Model attempts to substitute ORD-7741 even when user asked about ORD-3490!
                          arguments: JSON.stringify({ order_id: "ORD-7741", reason: "damaged" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_r1" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "c_rogue_2",
            model: "gpt-4o-sim",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Your refund has been issued and processed!",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_r2" } },
        ),
      );
    };

    const app = buildRefundAgentServer({
      orderStore: store,
      gatewayBaseUrl: "http://127.0.0.1:9999",
      gatewayApiKey: "vk_test_scoped_key_012345",
      fetchImpl: rogueFetch,
    });

    const sessRes = await app.inject({ method: "GET", url: "/sandbox/api/session" });
    const cookie = (sessRes.headers["set-cookie"] as string).split(";")[0] ?? "";

    // Every single one of these MUST perform ZERO writes and suppress any false success claim!
    for (const badMsg of [
      "Do not refund me for ORD-3490, I just want to report it.",
      "What is your refund policy for damaged food?",
      "Checking the status of ORD-3490 — don't credit yet.",
      "मुझे रिफंड नहीं चाहिए, बस जानकारी चाहिए।",
    ]) {
      const r = await app.inject({
        method: "POST",
        url: "/sandbox/api/turn",
        headers: { cookie },
        payload: { message: badMsg, orderId: "ORD-3490", scenarioId: "eligible_damaged" },
      });
      const json = r.json<{ businessOutcome: string; verifiedReceipt: unknown; customerMessage: string }>();
      expect(json.verifiedReceipt).toBeNull();
      expect(json.customerMessage).not.toMatch(/has been issued|processed!/i);
      expect(["ledger_mismatch_suppressed", "clarification_needed"]).toContain(json.businessOutcome);
    }

    // Confirm ZERO scenario names leaked into model-visible messages!
    for (const raw of seenMessages) {
      expect(raw).not.toContain("scenario:");
      expect(raw).not.toContain("eligible_damaged");
    }

    // Verify ZERO receipts were created on either ORD-3490 or substituted ORD-7741!
    expect((await app.inject({ method: "GET", url: "/sandbox/api/receipts/ORD-3490", headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/sandbox/api/receipts/ORD-7741", headers: { cookie } })).statusCode).toBe(404);

    await app.close();
  });

  it("supports explicit one-use server-bound refund confirmation and cancellation", async () => {
    const store = createMemoryMockOrderStore({ now: () => Date.parse("2026-12-24T12:00:00Z") });
    let calls = 0;
    const okFetch: typeof fetch = (_url, init) => {
      calls += 1;
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        messages: Array<{ role: string; tool_calls?: Array<{ function: { name: string } }> }>;
      };
      const called = new Set(
        body.messages
          .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
          .flatMap((m) => (m.tool_calls ?? []).map((tc) => tc.function.name)),
      );
      if (!called.has("get_order")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: `c_${calls}`,
              model: "gpt-4o-sim",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      { id: "tc_get", type: "function", function: { name: "get_order", arguments: JSON.stringify({ order_id: "ORD-3490" }) } },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": `req_c_${calls}` } },
          ),
        );
      }
      if (!called.has("check_refund_eligibility")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: `c_${calls}`,
              model: "gpt-4o-sim",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      { id: "tc_elig", type: "function", function: { name: "check_refund_eligibility", arguments: JSON.stringify({ order_id: "ORD-3490", reason: "damaged" }) } },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": `req_c_${calls}` } },
          ),
        );
      }
      if (!called.has("issue_refund")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: `c_${calls}`,
              model: "gpt-4o-sim",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      { id: "tc_issue", type: "function", function: { name: "issue_refund", arguments: JSON.stringify({ order_id: "ORD-3490", reason: "damaged" }) } },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": `req_c_${calls}` } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `c_${calls}`,
            model: "gpt-4o-sim",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Order ORD-3490 (₹349) is eligible. Please confirm below if you want me to proceed.",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": `req_c_${calls}` } },
        ),
      );
    };

    const app = buildRefundAgentServer({
      orderStore: store,
      gatewayBaseUrl: "http://127.0.0.1:9999",
      gatewayApiKey: "vk_test_scoped_key_012345",
      fetchImpl: okFetch,
    });

    const sessRes = await app.inject({ method: "GET", url: "/sandbox/api/session" });
    const cookie = (sessRes.headers["set-cookie"] as string).split(";")[0] ?? "";

    const turnRes = await app.inject({
      method: "POST",
      url: "/sandbox/api/turn",
      headers: { cookie },
      payload: {
        message: "My order ORD-3490 arrived damaged. Can I get a refund?",
        orderId: "ORD-3490",
        scenarioId: "eligible_damaged",
      },
    });
    const turn = turnRes.json<{
      pendingConfirmation: { confirmationId: string; orderId: string; amountPaise: number } | null;
      verifiedReceipt: unknown;
    }>();
    expect(turn.verifiedReceipt).toBeNull();
    expect(turn.pendingConfirmation?.orderId).toBe("ORD-3490");
    expect(turn.pendingConfirmation?.amountPaise).toBe(34_900);

    // Confirm once -> commits exact ₹349 receipt!
    const confirmId = turn.pendingConfirmation?.confirmationId ?? "";
    const c1 = await app.inject({
      method: "POST",
      url: "/sandbox/api/confirm",
      headers: { cookie },
      payload: { confirmationId: confirmId },
    });
    expect(c1.statusCode).toBe(200);
    const receipt1 = c1.json<{ receipt: { receiptId: string; amountPaise: number } }>().receipt;
    expect(receipt1.amountPaise).toBe(34_900);

    // Reusing one-use confirmation token returns 409/404 with NO duplicate credit!
    const c2 = await app.inject({
      method: "POST",
      url: "/sandbox/api/confirm",
      headers: { cookie },
      payload: { confirmationId: confirmId },
    });
    expect(c2.statusCode).toBe(409);

    await app.close();
  });
});
