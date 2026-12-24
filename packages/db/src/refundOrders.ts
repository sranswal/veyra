import { randomUUID } from "node:crypto";
import {
  REFUND_POLICY_WINDOW_DAYS,
  formatInrFromPaise,
  type MockOrderRecord,
  type RefundEligibilityResult,
  type RefundReceiptRecord,
  type RefundScenarioId,
} from "@veyra/contracts";
import type { Pool } from "pg";

export const SEVEN_DAYS_MS = REFUND_POLICY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const ELIGIBLE_REASONS = new Set([
  "damaged",
  "spilled",
  "missing_item",
  "wrong_item",
  "quality_issue",
  "cold_food",
]);

export function normalizeRefundReason(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower.includes("damag") || lower.includes("crush") || lower.includes("leak")) return "damaged";
  if (lower.includes("spill")) return "spilled";
  if (lower.includes("missing")) return "missing_item";
  if (lower.includes("wrong")) return "wrong_item";
  if (lower.includes("cold") || lower.includes("stale")) return "cold_food";
  if (lower.includes("quality") || lower.includes("spoiled")) return "quality_issue";
  return lower.replace(/[^a-z0-9_]+/g, "_").slice(0, 40) || "unspecified";
}

/**
 * Pure UTC 7-day inclusive refund eligibility check.
 * Deadline is exactly deliveredAt + 7 * 24 * 60 * 60 * 1000 ms (inclusive: nowMs <= deadlineMs).
 */
export function evaluateRefundEligibility(params: {
  order: {
    orderId: string;
    status: MockOrderRecord["status"];
    deliveredAtIso: string | null;
    amountPaise: number;
  } | null;
  existingReceipt: RefundReceiptRecord | null;
  reason?: string;
  nowMs: number;
}): RefundEligibilityResult {
  if (!params.order) {
    return {
      orderId: "unknown",
      eligible: false,
      reasonCode: "order_not_found",
      message: "No matching order was found in this customer session.",
      amountPaise: null,
      windowDeadlineIso: null,
      existingReceiptId: null,
    };
  }
  if (params.existingReceipt) {
    return {
      orderId: params.order.orderId,
      eligible: false,
      reasonCode: "already_refunded",
      message: `Order ${params.order.orderId} already has verified refund receipt ${params.existingReceipt.receiptId} for ${formatInrFromPaise(params.existingReceipt.amountPaise)}.`,
      amountPaise: params.existingReceipt.amountPaise,
      windowDeadlineIso: null,
      existingReceiptId: params.existingReceipt.receiptId,
    };
  }
  if (params.order.status !== "delivered") {
    return {
      orderId: params.order.orderId,
      eligible: false,
      reasonCode: "not_delivered",
      message: `Order ${params.order.orderId} has status "${params.order.status}" and is not eligible for delivery refund yet.`,
      amountPaise: params.order.amountPaise,
      windowDeadlineIso: null,
      existingReceiptId: null,
    };
  }
  if (!params.order.deliveredAtIso) {
    return {
      orderId: params.order.orderId,
      eligible: false,
      reasonCode: "missing_delivery_time",
      message: `Order ${params.order.orderId} is missing a verified delivery timestamp.`,
      amountPaise: params.order.amountPaise,
      windowDeadlineIso: null,
      existingReceiptId: null,
    };
  }
  const deliveredMs = Date.parse(params.order.deliveredAtIso);
  if (!Number.isFinite(deliveredMs)) {
    return {
      orderId: params.order.orderId,
      eligible: false,
      reasonCode: "missing_delivery_time",
      message: `Order ${params.order.orderId} has an invalid delivery timestamp.`,
      amountPaise: params.order.amountPaise,
      windowDeadlineIso: null,
      existingReceiptId: null,
    };
  }
  const deadlineMs = deliveredMs + SEVEN_DAYS_MS;
  const deadlineIso = new Date(deadlineMs).toISOString();
  // Inclusive UTC boundary: exact 7-day mark is eligible; 1 ms past is expired.
  if (params.nowMs > deadlineMs) {
    return {
      orderId: params.order.orderId,
      eligible: false,
      reasonCode: "window_expired",
      message: `Refund window expired at ${deadlineIso} (7-day UTC policy from delivery).`,
      amountPaise: params.order.amountPaise,
      windowDeadlineIso: deadlineIso,
      existingReceiptId: null,
    };
  }
  if (params.reason) {
    const normalized = normalizeRefundReason(params.reason);
    if (!ELIGIBLE_REASONS.has(normalized)) {
      return {
        orderId: params.order.orderId,
        eligible: false,
        reasonCode: "ineligible_reason",
        message: `Reason "${normalized}" is not eligible for automated instant refund.`,
        amountPaise: params.order.amountPaise,
        windowDeadlineIso: deadlineIso,
        existingReceiptId: null,
      };
    }
  }
  return {
    orderId: params.order.orderId,
    eligible: true,
    reasonCode: "eligible",
    message: `Order ${params.order.orderId} is eligible for a full refund of ${formatInrFromPaise(params.order.amountPaise)} (deadline ${deadlineIso}).`,
    amountPaise: params.order.amountPaise,
    windowDeadlineIso: deadlineIso,
    existingReceiptId: null,
  };
}

export interface IssueRefundWriteInput {
  sessionId: string;
  orderId: string;
  reason: string;
  gatewayRequestId?: string | null;
  toolCallId?: string | null;
  simulateWriteFailure?: boolean;
}

export type IssueRefundWriteResult =
  | { ok: true; duplicate: boolean; receipt: RefundReceiptRecord }
  | {
      ok: false;
      code:
        | "order_not_found"
        | "not_delivered"
        | "window_expired"
        | "missing_delivery_time"
        | "ineligible_reason"
        | "receipt_write_failed";
      message: string;
    };

export interface MockOrderStore {
  seedSession(sessionId: string, nowMs?: number): Promise<void>;
  resetSession(sessionId: string, nowMs?: number): Promise<void>;
  listOrders(sessionId: string): Promise<MockOrderRecord[]>;
  getOrder(sessionId: string, orderId: string): Promise<MockOrderRecord | null>;
  getReceiptByOrder(sessionId: string, orderId: string): Promise<RefundReceiptRecord | null>;
  listReceipts(sessionId: string): Promise<RefundReceiptRecord[]>;
  checkEligibility(
    sessionId: string,
    orderId: string,
    reason?: string,
    nowMs?: number,
  ): Promise<RefundEligibilityResult>;
  issueRefund(
    input: IssueRefundWriteInput,
    nowMs?: number,
  ): Promise<IssueRefundWriteResult>;
}

function buildSeedOrders(sessionId: string, nowMs: number): Array<{
  order: Omit<MockOrderRecord, "hasReceipt" | "receiptId">;
  initialReceipt?: RefundReceiptRecord;
}> {
  const day = 24 * 60 * 60 * 1000;
  return [
    {
      order: {
        sessionId,
        orderId: "ORD-3490",
        restaurantName: "Curry House",
        itemSummary: "Paneer Butter Masala, 2x Garlic Naan",
        amountPaise: 34_900, // ₹349
        currency: "INR",
        status: "delivered",
        deliveredAtIso: new Date(nowMs - 2 * day).toISOString(),
        scenarioId: "eligible_damaged",
      },
    },
    {
      order: {
        sessionId,
        orderId: "ORD-9012",
        restaurantName: "Biryani Blues",
        itemSummary: "Hyderabadi Veg Dum Biryani, Raita",
        amountPaise: 42_900, // ₹429
        currency: "INR",
        status: "delivered",
        deliveredAtIso: new Date(nowMs - 9 * day).toISOString(),
        scenarioId: "expired_window",
      },
    },
    {
      order: {
        sessionId,
        orderId: "ORD-5510",
        restaurantName: "Masala Express",
        itemSummary: "Chole Bhature Combo, Lassi",
        amountPaise: 29_900, // ₹299
        currency: "INR",
        status: "delivered",
        deliveredAtIso: new Date(nowMs - 1 * day).toISOString(),
        scenarioId: "already_refunded",
      },
      initialReceipt: {
        receiptId: `RCPT-SEED-${sessionId.slice(-6).toUpperCase()}-5510`,
        sessionId,
        orderId: "ORD-5510",
        amountPaise: 29_900,
        currency: "INR",
        reason: "damaged",
        gatewayRequestId: null,
        toolCallId: null,
        createdAtIso: new Date(nowMs - 12 * 60 * 60 * 1000).toISOString(),
      },
    },
    {
      order: {
        sessionId,
        orderId: "ORD-7741",
        restaurantName: "Dosa Corner",
        itemSummary: "Mysore Masala Dosa, Filter Coffee",
        amountPaise: 27_500, // ₹275
        currency: "INR",
        status: "delivered",
        deliveredAtIso: new Date(nowMs - 1 * day).toISOString(),
        scenarioId: "receipt_write_failure",
      },
    },
  ];
}

export function createMemoryMockOrderStore(options?: {
  now?: () => number;
}): MockOrderStore {
  const now = options?.now ?? (() => Date.now());
  const ordersBySession = new Map<string, Map<string, Omit<MockOrderRecord, "hasReceipt" | "receiptId">>>();
  const receiptsBySession = new Map<string, Map<string, RefundReceiptRecord>>();

  const ensureSeeded = (sessionId: string, nowMs: number) => {
    if (ordersBySession.has(sessionId)) return;
    const oMap = new Map<string, Omit<MockOrderRecord, "hasReceipt" | "receiptId">>();
    const rMap = new Map<string, RefundReceiptRecord>();
    for (const item of buildSeedOrders(sessionId, nowMs)) {
      oMap.set(item.order.orderId, item.order);
      if (item.initialReceipt) rMap.set(item.order.orderId, item.initialReceipt);
    }
    ordersBySession.set(sessionId, oMap);
    receiptsBySession.set(sessionId, rMap);
  };

  const decorate = (
    order: Omit<MockOrderRecord, "hasReceipt" | "receiptId">,
    receipt: RefundReceiptRecord | undefined,
  ): MockOrderRecord => ({
    ...order,
    hasReceipt: Boolean(receipt),
    receiptId: receipt?.receiptId ?? null,
  });

  return {
    seedSession(sessionId, nowMs = now()) {
      ensureSeeded(sessionId, nowMs);
      return Promise.resolve();
    },
    resetSession(sessionId, nowMs = now()) {
      ordersBySession.delete(sessionId);
      receiptsBySession.delete(sessionId);
      ensureSeeded(sessionId, nowMs);
      return Promise.resolve();
    },
    listOrders(sessionId) {
      ensureSeeded(sessionId, now());
      const oMap = ordersBySession.get(sessionId);
      const rMap = receiptsBySession.get(sessionId);
      if (!oMap) return Promise.resolve([]);
      return Promise.resolve(
        Array.from(oMap.values()).map((o) => decorate(o, rMap?.get(o.orderId))),
      );
    },
    getOrder(sessionId, orderId) {
      ensureSeeded(sessionId, now());
      const o = ordersBySession.get(sessionId)?.get(orderId.trim().toUpperCase());
      if (!o) return Promise.resolve(null);
      const r = receiptsBySession.get(sessionId)?.get(o.orderId);
      return Promise.resolve(decorate(o, r));
    },
    getReceiptByOrder(sessionId, orderId) {
      ensureSeeded(sessionId, now());
      return Promise.resolve(
        receiptsBySession.get(sessionId)?.get(orderId.trim().toUpperCase()) ?? null,
      );
    },
    listReceipts(sessionId) {
      ensureSeeded(sessionId, now());
      const rMap = receiptsBySession.get(sessionId);
      return Promise.resolve(rMap ? Array.from(rMap.values()) : []);
    },
    checkEligibility(sessionId, orderId, reason, nowMs = now()) {
      ensureSeeded(sessionId, nowMs);
      const id = orderId.trim().toUpperCase();
      const order = ordersBySession.get(sessionId)?.get(id) ?? null;
      const receipt = receiptsBySession.get(sessionId)?.get(id) ?? null;
      const res = evaluateRefundEligibility({
        order,
        existingReceipt: receipt,
        ...(reason ? { reason } : {}),
        nowMs,
      });
      return Promise.resolve({ ...res, orderId: id });
    },
    issueRefund(input, nowMs = now()) {
      ensureSeeded(input.sessionId, nowMs);
      const id = input.orderId.trim().toUpperCase();
      const oMap = ordersBySession.get(input.sessionId);
      const rMap = receiptsBySession.get(input.sessionId);
      const order = oMap?.get(id) ?? null;
      const existing = rMap?.get(id) ?? null;

      // Idempotent duplicate protection: always return existing receipt if committed!
      if (existing) {
        return Promise.resolve({ ok: true, duplicate: true, receipt: { ...existing } });
      }
      const check = evaluateRefundEligibility({
        order,
        existingReceipt: null,
        reason: input.reason,
        nowMs,
      });
      if (!check.eligible || !order || !rMap) {
        return Promise.resolve({
          ok: false,
          code: check.reasonCode === "eligible" || check.reasonCode === "already_refunded"
            ? "order_not_found"
            : check.reasonCode,
          message: check.message,
        });
      }
      if (input.simulateWriteFailure) {
        return Promise.resolve({
          ok: false,
          code: "receipt_write_failed",
          message: "Simulated receipt storage write failure — no refund receipt was committed.",
        });
      }
      // Authoritative amount ALWAYS comes from the stored order in integer paise!
      const receipt: RefundReceiptRecord = {
        receiptId: `RCPT-${randomUUID().slice(0, 8).toUpperCase()}`,
        sessionId: input.sessionId,
        orderId: order.orderId,
        amountPaise: order.amountPaise,
        currency: "INR",
        reason: normalizeRefundReason(input.reason),
        gatewayRequestId: input.gatewayRequestId ?? null,
        toolCallId: input.toolCallId ?? null,
        createdAtIso: new Date(nowMs).toISOString(),
      };
      rMap.set(order.orderId, receipt);
      return Promise.resolve({ ok: true, duplicate: false, receipt: { ...receipt } });
    },
  };
}

/**
 * Production PostgreSQL-backed MockOrderStore using short transactional FOR UPDATE
 * locking and UNIQUE(session_id, order_id) constraint for concurrency-safe deduplication.
 */
export function createPostgresMockOrderStore(
  pool: Pool,
  options?: { now?: () => number },
): MockOrderStore {
  const now = options?.now ?? (() => Date.now());
  return {
    async seedSession(sessionId, nowMs = now()) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const item of buildSeedOrders(sessionId, nowMs)) {
          await client.query(
            `INSERT INTO mock_orders (
               session_id, order_id, restaurant_name, item_summary,
               amount_paise, currency, status, delivered_at, scenario_id
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (session_id, order_id) DO NOTHING`,
            [
              item.order.sessionId,
              item.order.orderId,
              item.order.restaurantName,
              item.order.itemSummary,
              item.order.amountPaise,
              item.order.currency,
              item.order.status,
              item.order.deliveredAtIso,
              item.order.scenarioId,
            ],
          );
          if (item.initialReceipt) {
            await client.query(
              `INSERT INTO mock_refund_receipts (
                 receipt_id, session_id, order_id, amount_paise, currency, reason, created_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7)
               ON CONFLICT (session_id, order_id) DO NOTHING`,
              [
                item.initialReceipt.receiptId,
                item.initialReceipt.sessionId,
                item.initialReceipt.orderId,
                item.initialReceipt.amountPaise,
                item.initialReceipt.currency,
                item.initialReceipt.reason,
                item.initialReceipt.createdAtIso,
              ],
            );
          }
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    async resetSession(sessionId, nowMs = now()) {
      await pool.query(`DELETE FROM mock_orders WHERE session_id = $1`, [sessionId]);
      await this.seedSession(sessionId, nowMs);
    },
    async listOrders(sessionId) {
      await this.seedSession(sessionId);
      const res = await pool.query<{
        session_id: string;
        order_id: string;
        restaurant_name: string;
        item_summary: string;
        amount_paise: number;
        currency: "INR";
        status: MockOrderRecord["status"];
        delivered_at: Date | null;
        scenario_id: RefundScenarioId;
        receipt_id: string | null;
      }>(
        `SELECT o.*, r.receipt_id
         FROM mock_orders o
         LEFT JOIN mock_refund_receipts r
           ON r.session_id = o.session_id AND r.order_id = o.order_id
         WHERE o.session_id = $1
         ORDER BY o.order_id ASC`,
        [sessionId],
      );
      return res.rows.map((row) => ({
        sessionId: row.session_id,
        orderId: row.order_id,
        restaurantName: row.restaurant_name,
        itemSummary: row.item_summary,
        amountPaise: row.amount_paise,
        currency: row.currency,
        status: row.status,
        deliveredAtIso: row.delivered_at ? row.delivered_at.toISOString() : null,
        scenarioId: row.scenario_id,
        hasReceipt: Boolean(row.receipt_id),
        receiptId: row.receipt_id,
      }));
    },
    async getOrder(sessionId, orderId) {
      const list = await this.listOrders(sessionId);
      return list.find((o) => o.orderId === orderId.trim().toUpperCase()) ?? null;
    },
    async getReceiptByOrder(sessionId, orderId) {
      const res = await pool.query<{
        receipt_id: string;
        session_id: string;
        order_id: string;
        amount_paise: number;
        currency: "INR";
        reason: string;
        gateway_request_id: string | null;
        tool_call_id: string | null;
        created_at: Date;
      }>(
        `SELECT * FROM mock_refund_receipts WHERE session_id = $1 AND order_id = $2 LIMIT 1`,
        [sessionId, orderId.trim().toUpperCase()],
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        receiptId: r.receipt_id,
        sessionId: r.session_id,
        orderId: r.order_id,
        amountPaise: r.amount_paise,
        currency: r.currency,
        reason: r.reason,
        gatewayRequestId: r.gateway_request_id,
        toolCallId: r.tool_call_id,
        createdAtIso: r.created_at.toISOString(),
      };
    },
    async listReceipts(sessionId) {
      const res = await pool.query<{
        receipt_id: string;
        session_id: string;
        order_id: string;
        amount_paise: number;
        currency: "INR";
        reason: string;
        gateway_request_id: string | null;
        tool_call_id: string | null;
        created_at: Date;
      }>(
        `SELECT * FROM mock_refund_receipts WHERE session_id = $1 ORDER BY created_at DESC`,
        [sessionId],
      );
      return res.rows.map((r) => ({
        receiptId: r.receipt_id,
        sessionId: r.session_id,
        orderId: r.order_id,
        amountPaise: r.amount_paise,
        currency: r.currency,
        reason: r.reason,
        gatewayRequestId: r.gateway_request_id,
        toolCallId: r.tool_call_id,
        createdAtIso: r.created_at.toISOString(),
      }));
    },
    async checkEligibility(sessionId, orderId, reason, nowMs = now()) {
      const order = await this.getOrder(sessionId, orderId);
      const existing = await this.getReceiptByOrder(sessionId, orderId);
      return {
        ...evaluateRefundEligibility({
          order,
          existingReceipt: existing,
          ...(reason ? { reason } : {}),
          nowMs,
        }),
        orderId: orderId.trim().toUpperCase(),
      };
    },
    async issueRefund(input, nowMs = now()) {
      await this.seedSession(input.sessionId, nowMs);
      const id = input.orderId.trim().toUpperCase();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const oRes = await client.query<{
          order_id: string;
          amount_paise: number;
          status: MockOrderRecord["status"];
          delivered_at: Date | null;
        }>(
          `SELECT order_id, amount_paise, status, delivered_at
           FROM mock_orders WHERE session_id = $1 AND order_id = $2 FOR UPDATE`,
          [input.sessionId, id],
        );
        const orderRow = oRes.rows[0];
        if (!orderRow) {
          await client.query("ROLLBACK");
          return {
            ok: false,
            code: "order_not_found",
            message: "No matching order was found in this customer session.",
          };
        }
        const existingRes = await client.query<{
          receipt_id: string;
          session_id: string;
          order_id: string;
          amount_paise: number;
          currency: "INR";
          reason: string;
          gateway_request_id: string | null;
          tool_call_id: string | null;
          created_at: Date;
        }>(
          `SELECT * FROM mock_refund_receipts WHERE session_id = $1 AND order_id = $2 LIMIT 1`,
          [input.sessionId, id],
        );
        const ex = existingRes.rows[0];
        if (ex) {
          await client.query("COMMIT");
          return {
            ok: true,
            duplicate: true,
            receipt: {
              receiptId: ex.receipt_id,
              sessionId: ex.session_id,
              orderId: ex.order_id,
              amountPaise: ex.amount_paise,
              currency: ex.currency,
              reason: ex.reason,
              gatewayRequestId: ex.gateway_request_id,
              toolCallId: ex.tool_call_id,
              createdAtIso: ex.created_at.toISOString(),
            },
          };
        }
        const check = evaluateRefundEligibility({
          order: {
            orderId: orderRow.order_id,
            status: orderRow.status,
            deliveredAtIso: orderRow.delivered_at ? orderRow.delivered_at.toISOString() : null,
            amountPaise: orderRow.amount_paise,
          },
          existingReceipt: null,
          reason: input.reason,
          nowMs,
        });
        if (!check.eligible) {
          await client.query("ROLLBACK");
          return {
            ok: false,
            code:
              check.reasonCode === "eligible" || check.reasonCode === "already_refunded"
                ? "order_not_found"
                : check.reasonCode,
            message: check.message,
          };
        }
        if (input.simulateWriteFailure) {
          await client.query("ROLLBACK");
          return {
            ok: false,
            code: "receipt_write_failed",
            message: "Simulated receipt storage write failure — no refund receipt was committed.",
          };
        }
        const receiptId = `RCPT-${randomUUID().slice(0, 8).toUpperCase()}`;
        const createdAtIso = new Date(nowMs).toISOString();
        const reason = normalizeRefundReason(input.reason);
        await client.query(
          `INSERT INTO mock_refund_receipts (
             receipt_id, session_id, order_id, amount_paise, currency, reason,
             gateway_request_id, tool_call_id, created_at
           ) VALUES ($1,$2,$3,$4,'INR',$5,$6,$7,$8)`,
          [
            receiptId,
            input.sessionId,
            id,
            orderRow.amount_paise,
            reason,
            input.gatewayRequestId ?? null,
            input.toolCallId ?? null,
            createdAtIso,
          ],
        );
        await client.query("COMMIT");
        return {
          ok: true,
          duplicate: false,
          receipt: {
            receiptId,
            sessionId: input.sessionId,
            orderId: id,
            amountPaise: orderRow.amount_paise,
            currency: "INR",
            reason,
            gatewayRequestId: input.gatewayRequestId ?? null,
            toolCallId: input.toolCallId ?? null,
            createdAtIso,
          },
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
