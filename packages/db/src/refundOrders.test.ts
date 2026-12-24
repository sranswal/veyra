import { describe, expect, it } from "vitest";
import {
  SEVEN_DAYS_MS,
  createMemoryMockOrderStore,
  evaluateRefundEligibility,
} from "./refundOrders.js";

describe("05B MockOrderStore & 7-day UTC inclusive policy", () => {
  it("treats the exact 7-day UTC boundary as eligible and 1 ms past as expired", () => {
    const deliveredAt = "2026-12-10T12:00:00.000Z";
    const deliveredMs = Date.parse(deliveredAt);
    const order = {
      orderId: "ORD-3490",
      status: "delivered" as const,
      deliveredAtIso: deliveredAt,
      amountPaise: 34_900,
    };

    const exact = evaluateRefundEligibility({
      order,
      existingReceipt: null,
      reason: "damaged",
      nowMs: deliveredMs + SEVEN_DAYS_MS,
    });
    expect(exact.eligible).toBe(true);
    expect(exact.amountPaise).toBe(34_900);

    const expired = evaluateRefundEligibility({
      order,
      existingReceipt: null,
      reason: "damaged",
      nowMs: deliveredMs + SEVEN_DAYS_MS + 1,
    });
    expect(expired.eligible).toBe(false);
    expect(expired.reasonCode).toBe("window_expired");
  });

  it("prevents duplicate credits under concurrent issueRefund calls and isolates sessions", async () => {
    const store = createMemoryMockOrderStore({ now: () => Date.parse("2026-12-24T12:00:00Z") });
    await store.seedSession("sess_a");
    await store.seedSession("sess_b");

    const results = await Promise.all([
      store.issueRefund({ sessionId: "sess_a", orderId: "ORD-3490", reason: "damaged" }),
      store.issueRefund({ sessionId: "sess_a", orderId: "ORD-3490", reason: "damaged" }),
      store.issueRefund({ sessionId: "sess_a", orderId: "ORD-3490", reason: "damaged" }),
    ]);

    const okResults = results.filter((r) => r.ok);
    expect(okResults).toHaveLength(3);
    const receiptIds = new Set(okResults.map((r) => r.receipt.receiptId));
    expect(receiptIds.size).toBe(1);
    expect(okResults.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(okResults.filter((r) => r.duplicate)).toHaveLength(2);
    expect(okResults[0]?.receipt.amountPaise).toBe(34_900);

    // Session B is strictly isolated: ORD-3490 has NO receipt in sess_b!
    expect(await store.getReceiptByOrder("sess_b", "ORD-3490")).toBeNull();
    // Write failure writes NO receipt
    const failRes = await store.issueRefund({
      sessionId: "sess_a",
      orderId: "ORD-7741",
      reason: "spilled",
      simulateWriteFailure: true,
    });
    expect(failRes.ok).toBe(false);
    expect(await store.getReceiptByOrder("sess_a", "ORD-7741")).toBeNull();
  });
});
