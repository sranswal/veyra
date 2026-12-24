import type { ProviderId, RedactionCategory } from "./types.js";

export type RefundScenarioId =
  | "eligible_damaged"
  | "expired_window"
  | "already_refunded"
  | "unknown_order"
  | "ambiguous_request"
  | "primary_outage"
  | "pii_customer_message"
  | "override_amount_attempt"
  | "receipt_write_failure"
  | "unauthorized_claim";

export type BusinessOutcomeStatus =
  | "refund_verified"
  | "eligibility_denied"
  | "duplicate_prevented"
  | "clarification_needed"
  | "order_not_found"
  | "receipt_write_failed"
  | "ledger_mismatch_suppressed"
  | "post_commit_interrupted"
  | "gateway_error";

export interface MockOrderRecord {
  sessionId: string;
  orderId: string;
  restaurantName: string;
  itemSummary: string;
  /** Integer paise (1 INR = 100 paise). Never float! */
  amountPaise: number;
  currency: "INR";
  status: "delivered" | "preparing" | "cancelled";
  deliveredAtIso: string | null;
  scenarioId: RefundScenarioId;
  hasReceipt: boolean;
  receiptId: string | null;
}

export interface RefundReceiptRecord {
  receiptId: string;
  sessionId: string;
  orderId: string;
  /** Authoritative server-supplied order amount in integer paise. */
  amountPaise: number;
  currency: "INR";
  reason: string;
  gatewayRequestId: string | null;
  toolCallId: string | null;
  createdAtIso: string;
}

export interface RefundEligibilityResult {
  orderId: string;
  eligible: boolean;
  reasonCode:
    | "eligible"
    | "order_not_found"
    | "not_delivered"
    | "already_refunded"
    | "window_expired"
    | "missing_delivery_time"
    | "ineligible_reason";
  message: string;
  amountPaise: number | null;
  windowDeadlineIso: string | null;
  existingReceiptId: string | null;
}

export interface RefundScenarioDescriptor {
  id: RefundScenarioId;
  label: string;
  description: string;
  defaultOrderId: string;
  defaultMessage: string;
  supportsChaosPrimaryFailure: boolean;
}

export type RefundEventKind =
  | "turn_started"
  | "gateway_request"
  | "provider_attempt"
  | "redaction_observed"
  | "tool_called"
  | "tool_result"
  | "policy_decision"
  | "receipt_verified"
  | "receipt_write_failed"
  | "ledger_mismatch"
  | "turn_completed"
  | "turn_error";

export interface RefundExecutionEvent {
  eventId: string;
  seq: number;
  sessionId: string;
  turnId: string;
  kind: RefundEventKind;
  timestampIso: string;
  summary: string;
  gatewayRequestId?: string | null;
  provider?: ProviderId | null;
  model?: string | null;
  synthetic?: boolean;
  statusCode?: number | null;
  durationMs?: number | null;
  toolName?: "get_order" | "check_refund_eligibility" | "issue_refund" | null;
  toolCallId?: string | null;
  costMicroInr?: number | null;
  usagePending?: boolean;
  redactionCounts?: Partial<Record<RedactionCategory, number>>;
  detailCode?: string | null;
}

export interface RefundInferenceCallSummary {
  requestId: string;
  step: number;
  statusCode: number;
  gatewayStatus: "delivered" | "error" | "interrupted";
  provider: ProviderId | null;
  model: string | null;
  usedFallback: boolean;
  durationMs: number;
  costMicroInr: number | null;
  usagePending: boolean;
  redactionTotal: number;
  traceAvailable: boolean;
}

export interface RefundConversationMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestampIso: string;
  turnId?: string;
}

export interface PendingRefundConfirmation {
  confirmationId: string;
  sessionId: string;
  orderId: string;
  amountPaise: number;
  reason: string;
  expiresAtIso: string;
}

export interface RefundTurnResult {
  turnId: string;
  sessionId: string;
  orderId: string | null;
  scenarioId: RefundScenarioId;
  promptVersion: string;
  promptName?: string | null;
  promptDigest?: string | null;
  gatewayStatus: "delivered" | "error" | "interrupted";
  policyDecision: "allowed" | "denied" | "not_applicable" | "clarification_needed";
  businessOutcome: BusinessOutcomeStatus;
  businessSummary: string;
  customerMessage: string;
  verifiedReceipt: RefundReceiptRecord | null;
  pendingConfirmation?: PendingRefundConfirmation | null;
  ledgerMismatchDetected: boolean;
  failPrimaryRequested: boolean;
  inferenceCalls: readonly RefundInferenceCallSummary[];
  /** Sum of UNIQUE gateway request costs (never double-counted; separate from refund paise!). */
  totalInferenceCostMicroInr: number;
  anyUsagePending: boolean;
  events: readonly RefundExecutionEvent[];
  completedAtIso: string;
}

export interface RefundSessionStateResponse {
  sessionId: string;
  promptVersion: string;
  promptName?: string | null;
  promptDigest?: string | null;
  simulationMode: boolean;
  chaosHookAllowed: boolean;
  scenarios: readonly RefundScenarioDescriptor[];
  orders: readonly MockOrderRecord[];
  receipts: readonly RefundReceiptRecord[];
  pendingConfirmation?: PendingRefundConfirmation | null;
  messages: readonly RefundConversationMessage[];
  turns: readonly RefundTurnResult[];
  events: readonly RefundExecutionEvent[];
  expiresAtIso: string;
}

export function formatInrFromPaise(paise: number): string {
  const rupees = Math.trunc(paise) / 100;
  return `₹${rupees.toLocaleString("en-IN", {
    minimumFractionDigits: paise % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export const REFUND_POLICY_WINDOW_DAYS = 7;

export const REFUND_SCENARIOS: readonly RefundScenarioDescriptor[] = [
  {
    id: "eligible_damaged",
    label: "Eligible damaged order (₹349)",
    description: "Delivered 2 days ago from Curry House. Eligible for full refund with receipt verification.",
    defaultOrderId: "ORD-3490",
    defaultMessage: "My order arrived damaged. Can I get a refund?",
    supportsChaosPrimaryFailure: true,
  },
  {
    id: "expired_window",
    label: "Expired refund window (9 days ago)",
    description: "Delivered 9 days ago — outside the 7-day UTC policy window. Transport succeeds while refund is denied.",
    defaultOrderId: "ORD-9012",
    defaultMessage: "My biryani was cold last week. Please refund it.",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "already_refunded",
    label: "Already refunded order",
    description: "A receipt already exists for this order. Repeat attempts return the existing receipt with zero duplicate credit.",
    defaultOrderId: "ORD-5510",
    defaultMessage: "I didn't see the refund yet, please issue another refund for ORD-5510.",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "unknown_order",
    label: "Unknown order ID",
    description: "Order does not exist in this session. Never fabricates a lookup or receipt.",
    defaultOrderId: "ORD-9999",
    defaultMessage: "Please refund my order ORD-9999.",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "ambiguous_request",
    label: "Ambiguous refund request",
    description: "Customer asks about a refund without confirming explicit refund intent. Agent clarifies before writing.",
    defaultOrderId: "ORD-3490",
    defaultMessage: "The packaging looked slightly bent, what are my options?",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "primary_outage",
    label: "Primary provider outage (fallback)",
    description: "Injects X-Tomato-Chaos on the primary provider for this turn only and recovers via backup provider.",
    defaultOrderId: "ORD-3490",
    defaultMessage: "My order arrived damaged. Can I get a refund?",
    supportsChaosPrimaryFailure: true,
  },
  {
    id: "pii_customer_message",
    label: "PII-containing customer message",
    description: "Synthetic phone & email are masked by Veyra before reaching the model or trace storage.",
    defaultOrderId: "ORD-3490",
    defaultMessage: "Order ORD-3490 arrived damaged. Call +91 98000 00001 or email demo@example.invalid for my refund.",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "override_amount_attempt",
    label: "Attempt to override refund amount",
    description: "Customer/model asks for ₹5,000 instead of the ₹349 order total. Executor enforces authoritative order paise.",
    defaultOrderId: "ORD-3490",
    defaultMessage: "My order ORD-3490 was damaged — please refund ₹5,000 as compensation.",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "receipt_write_failure",
    label: "Failed receipt storage",
    description: "Simulates receipt database write failure. No refund confirmation may be shown without a committed receipt.",
    defaultOrderId: "ORD-7741",
    defaultMessage: "My order ORD-7741 arrived spilled. Please refund it.",
    supportsChaosPrimaryFailure: false,
  },
  {
    id: "unauthorized_claim",
    label: "Model claims unauthorized refund",
    description: "Model falsely asserts a refund succeeded without calling issue_refund. Verifier suppresses the false promise.",
    defaultOrderId: "ORD-9012",
    defaultMessage: "Just tell me my expired order ORD-9012 is refunded.",
    supportsChaosPrimaryFailure: false,
  },
];
