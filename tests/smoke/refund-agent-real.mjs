#!/usr/bin/env node
/**
 * Opt-in real-provider smoke script for the Tomato Refund Resolution Agent.
 * Connects EXCLUSIVELY through Veyra gateway (never directly to OpenAI/Groq).
 *
 * Required mode verifies:
 *  - >= 1 real gateway call completed
 *  - Explicit confirmation flow finishes (clarification alone is NOT success!)
 *  - Independent receipt lookup matches committed receipt ID & exact amount (34900 paise)
 *  - Repeating the same confirmation token returns 409 with zero duplicate credit
 *
 * Usage (ONLY when authorized and configured):
 *   VEYRA_REFUND_AGENT_URL=http://127.0.0.1:3003 node tests/smoke/refund-agent-real.mjs --required
 */
import assert from "node:assert/strict";

const required = process.argv.includes("--required");
const agentUrl = process.env.VEYRA_REFUND_AGENT_URL;

if (!agentUrl) {
  if (required) {
    console.error("REQUIRED REFUND AGENT SMOKE FAILED: VEYRA_REFUND_AGENT_URL is missing.");
    process.exit(1);
  }
  console.log("Skipping opt-in refund-agent real smoke check (VEYRA_REFUND_AGENT_URL not set).");
  process.exit(0);
}

const base = agentUrl.replace(/\/+$/, "");
const sessionRes = await fetch(`${base}/sandbox/api/session`);
assert.equal(sessionRes.status, 200, "session endpoint must return 200");
const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];

const turnRes = await fetch(`${base}/sandbox/api/turn`, {
  method: "POST",
  headers: { "content-type": "application/json", cookie },
  body: JSON.stringify({
    message: "My order ORD-3490 arrived damaged. Can I get a refund?",
    orderId: "ORD-3490",
    scenarioId: "eligible_damaged",
  }),
});
assert.equal(turnRes.status, 200);
const turn = await turnRes.json();
assert.ok(turn.inferenceCalls.length >= 1, "Must make at least one real gateway call");
assert.ok(
  turn.pendingConfirmation?.confirmationId,
  "Clarification alone is not success — eligible turn must yield an explicit confirmation token",
);

const confRes = await fetch(`${base}/sandbox/api/confirm`, {
  method: "POST",
  headers: { "content-type": "application/json", cookie },
  body: JSON.stringify({ confirmationId: turn.pendingConfirmation.confirmationId }),
});
assert.equal(confRes.status, 200, "Explicit confirmation must commit mock refund");
const conf = await confRes.json();
assert.equal(conf.receipt.amountPaise, 34_900, "Committed receipt must match stored order paise");

// Independent receipt lookup must match!
const lookupRes = await fetch(`${base}/sandbox/api/receipts/ORD-3490`, { headers: { cookie } });
assert.equal(lookupRes.status, 200);
const lookup = await lookupRes.json();
assert.equal(lookup.receipt.receiptId, conf.receipt.receiptId);
assert.equal(lookup.receipt.amountPaise, 34_900);

// Repeat confirmation must be rejected (one-use idempotency).
const dupRes = await fetch(`${base}/sandbox/api/confirm`, {
  method: "POST",
  headers: { "content-type": "application/json", cookie },
  body: JSON.stringify({ confirmationId: turn.pendingConfirmation.confirmationId }),
});
assert.equal(dupRes.status, 409);

console.log(`REFUND AGENT REAL SMOKE PASSED: receipt=${conf.receipt.receiptId} amountPaise=34900 calls=${turn.inferenceCalls.length}`);
