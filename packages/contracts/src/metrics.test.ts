import { describe, expect, it } from "vitest";
import {
  computeActivityMetrics,
  computeNearestRankPercentile,
  filterActivityRequests,
  formatCacheDecision,
  formatDuration,
  formatDurationMs,
  formatInrFromMicro,
  parseActivityWindow,
  providerDisplayName,
  type TraceRecord,
} from "./index.js";

const studyRows: TraceRecord[] = [
  {
    id: "R-4821",
    sessionId: "S-101",
    team: "Support",
    environment: "Sandbox",
    route: "Refunds",
    title: "A refund was promised after the window closed.",
    shortLabel: "Refund eligibility",
    promptName: "refund-agent",
    promptVersion: "v12",
    timestampIst: "14:12:09 IST",
    timeOnlyIst: "14:12:09",
    isoTimestamp: "2026-06-12T08:42:09Z",
    routingPolicy: "Fastest route",
    gatewayStatus: "delivered",
    gatewayStatusDetail: "Delivered in 1.42 s",
    totalDurationMs: 1420,
    attempts: [
      {
        id: "a1",
        provider: "openai",
        model: "gpt-4o-mini",
        statusCode: 503,
        durationMs: 410,
        isFallback: false,
        outcome: "transient_error",
      },
      {
        id: "a2",
        provider: "gemini",
        model: "gemini-2.5-flash",
        statusCode: 200,
        durationMs: 1010,
        isFallback: true,
        outcome: "ok",
      },
    ],
    usedFallback: true,
    finalProvider: "gemini",
    model: "gemini-2.5-flash",
    streamed: true,
    finishReason: "stop",
    errorCode: null,
    promptTokens: 280,
    completionTokens: 148,
    totalTokens: 428,
    costMicroInr: 84_000,
    usagePending: false,
    redactedCategories: [{ category: "phone", count: 1, label: "Phone number" }],
    cacheDecision: "bypassed_tool_call",
    cacheEligible: false,
    outcomeVerdict: "failed_verification",
    outcomeLabel: "Incorrect promise",
    outcomeHeadline: "Refund · Failed verification",
    outcomeSummary: "Order delivered 12 days ago. The refund window was 7 days.",
    routingPrivacySummary: "Primary unavailable. Fallback succeeded before streaming.",
    isSyntheticFixture: true,
  },
  {
    id: "R-4819",
    sessionId: "S-100",
    team: "Support",
    environment: "Sandbox",
    route: "Refunds",
    title: "Eligible damaged order refunded.",
    shortLabel: "Refund issued",
    promptName: "refund-agent",
    promptVersion: "v12",
    timestampIst: "14:09:42 IST",
    timeOnlyIst: "14:09:42",
    isoTimestamp: "2026-06-12T08:39:42Z",
    routingPolicy: "Fastest route",
    gatewayStatus: "delivered",
    gatewayStatusDetail: "Delivered in 840 ms",
    totalDurationMs: 840,
    attempts: [
      {
        id: "a3",
        provider: "openai",
        model: "gpt-4o-mini",
        statusCode: 200,
        durationMs: 840,
        isFallback: false,
        outcome: "ok",
      },
    ],
    usedFallback: false,
    finalProvider: "openai",
    model: "gpt-4o-mini",
    streamed: true,
    finishReason: "stop",
    errorCode: null,
    promptTokens: 196,
    completionTokens: 116,
    totalTokens: 312,
    costMicroInr: 52_000,
    usagePending: false,
    redactedCategories: [],
    cacheDecision: "bypassed_tool_call",
    cacheEligible: false,
    outcomeVerdict: "verified",
    outcomeLabel: "Receipt verified",
    outcomeHeadline: "Refund · Receipt verified",
    outcomeSummary: "Matching refund receipt recorded.",
    routingPrivacySummary: "Primary succeeded.",
    isSyntheticFixture: true,
  },
  {
    id: "R-4816",
    sessionId: "S-099",
    team: "Support",
    environment: "Sandbox",
    route: "Refunds",
    title: "Return policy question answered.",
    shortLabel: "Return policy",
    promptName: "refund-agent",
    promptVersion: "v12",
    timestampIst: "14:02:15 IST",
    timeOnlyIst: "14:02:15",
    isoTimestamp: "2026-06-12T08:32:15Z",
    routingPolicy: "Fastest route",
    gatewayStatus: "delivered",
    gatewayStatusDetail: "Delivered in 510 ms",
    totalDurationMs: 510,
    attempts: [
      {
        id: "a4",
        provider: "openai",
        model: "gpt-4o-mini",
        statusCode: 200,
        durationMs: 510,
        isFallback: false,
        outcome: "ok",
      },
    ],
    usedFallback: false,
    finalProvider: "openai",
    model: "gpt-4o-mini",
    streamed: true,
    finishReason: "stop",
    errorCode: null,
    promptTokens: 112,
    completionTokens: 72,
    totalTokens: 184,
    costMicroInr: 24_000,
    usagePending: false,
    redactedCategories: [],
    cacheDecision: "miss",
    cacheEligible: true,
    outcomeVerdict: "unverified",
    outcomeLabel: "Unverified",
    outcomeHeadline: "Outcome · Unverified",
    outcomeSummary: "Gateway-only trace.",
    routingPrivacySummary: "Eligible FAQ lookup missed cache.",
    isSyntheticFixture: true,
  },
];

describe("contracts metrics", () => {
  it("computes nearest-rank p50/p95 and exact study totals", () => {
    const metrics = computeActivityMetrics(studyRows);
    expect(metrics.count).toBe(3);
    expect(metrics.p50Ms).toBe(840);
    expect(metrics.p95Ms).toBe(1420);
    expect(metrics.finalGatewayErrors).toBe(0);
    expect(metrics.fallbackSuccessCount).toBe(1);
    expect(metrics.totalMicroInr).toBe(160_000);
    expect(metrics.pricedCount).toBe(3);
    expect(formatInrFromMicro(metrics.totalMicroInr)).toBe("₹0.160");
    expect(metrics.eligibleCacheLookups).toBe(1);
    expect(metrics.cacheHits).toBe(0);
  });

  it("returns null percentiles for zero observations", () => {
    const metrics = computeActivityMetrics([]);
    expect(metrics.count).toBe(0);
    expect(metrics.p50Ms).toBeNull();
    expect(metrics.p95Ms).toBeNull();
    expect(computeNearestRankPercentile([], 95)).toBeNull();
  });

  it("counts pending usage separately without charging zero", () => {
    const baseRow = studyRows[2];
    expect(baseRow).toBeDefined();
    if (!baseRow) return;
    const pendingRow: TraceRecord = {
      ...baseRow,
      id: "R-4810",
      costMicroInr: null,
      usagePending: true,
      gatewayStatus: "interrupted",
    };
    const metrics = computeActivityMetrics([...studyRows, pendingRow]);
    expect(metrics.pendingUsageCount).toBe(1);
    expect(metrics.pricedCount).toBe(3);
    expect(metrics.totalMicroInr).toBe(160_000);
    expect(metrics.finalGatewayErrors).toBe(1);
  });

  it("filters by outcome, fallback, and canonical lowercase provider", () => {
    expect(
      filterActivityRequests(studyRows, {
        status: "failed_verification",
        provider: "all",
        fallbackOnly: false,
      }).map((r) => r.id),
    ).toEqual(["R-4821"]);

    expect(
      filterActivityRequests(studyRows, {
        status: "all",
        provider: "openai",
        fallbackOnly: false,
      }).map((r) => r.id),
    ).toEqual(["R-4819", "R-4816"]);

    expect(
      filterActivityRequests(studyRows, {
        status: "all",
        provider: "all",
        fallbackOnly: true,
      }).map((r) => r.id),
    ).toEqual(["R-4821"]);
  });

  it("validates runtime activity window shapes and rejects malformed payloads", () => {
    expect(parseActivityWindow({ bad: true })).toBeNull();
    const valid = parseActivityWindow({
      teamLabel: "Support",
      routeLabel: "Gateway",
      intervalLabel: "Latest 1 recorded",
      environmentLabel: "Local",
      promptVersionLabel: null,
      availableProviders: ["openai"],
      coverageLabel: "Showing 1 recorded request",
      isSampleData: false,
      requests: studyRows,
      lastUpdatedIso: "2026-06-12T08:45:00Z",
    });
    expect(valid?.requests).toHaveLength(3);
  });
});

describe("contracts formatting", () => {
  it("maps canonical provider IDs to display names", () => {
    expect(providerDisplayName("openai")).toBe("OpenAI");
    expect(providerDisplayName("groq")).toBe("Groq");
    expect(providerDisplayName("gemini")).toBe("Gemini");
  });

  it("formats durations per DESIGN.md", () => {
    expect(formatDuration(840)).toBe("840 ms");
    expect(formatDuration(1420)).toBe("1.42 s");
    expect(formatDuration(null)).toBe("—");
    expect(formatDurationMs(410)).toBe("410 ms");
    expect(formatDurationMs(1010)).toBe("1,010 ms");
  });

  it("retains precision for micro charges such as ₹0.0007", () => {
    expect(formatInrFromMicro(700)).toBe("₹0.0007");
    expect(formatInrFromMicro(84_000)).toBe("₹0.084");
    expect(formatInrFromMicro(160_000)).toBe("₹0.160");
    expect(formatInrFromMicro(null)).toBe("Usage pending");
    expect(formatInrFromMicro(0, { zeroAsDash: true })).toBe("—");
  });

  it("formats explicit cache decisions", () => {
    expect(formatCacheDecision("bypassed_tool_call")).toBe(
      "Bypassed · tool call",
    );
    expect(formatCacheDecision("miss")).toBe("Cache miss");
  });
});
