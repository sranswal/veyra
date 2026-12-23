import { describe, expect, it } from "vitest";
import type { TraceEventV1 } from "@veyra/contracts";
import { createMemoryTraceStore } from "@veyra/db";
import { TraceWorker, type StreamEntry, type StreamQueueClient } from "./worker.js";

function sampleEvent(overrides?: Partial<TraceEventV1>): TraceEventV1 {
  return {
    schemaVersion: 1,
    eventId: "evt_1",
    requestId: "req_1",
    teamId: "team_a",
    teamSlug: "support",
    route: "/v1/chat/completions",
    environment: "local",
    requestedModel: "auto",
    routingPolicy: "default_team_route",
    startedAtIso: "2026-06-12T08:42:09Z",
    finishedAtIso: "2026-06-12T08:42:10Z",
    totalDurationMs: 650,
    gatewayStatus: "delivered",
    finishReason: "stop",
    errorCode: null,
    streamed: true,
    cacheDecision: "bypassed_disabled",
    cacheEligible: false,
    redactionCounts: { phone: 1 },
    promptTokens: 20,
    completionTokens: 10,
    totalTokens: 30,
    costMicroInr: null,
    usagePending: true,
    attempt: {
      attemptId: "att_1",
      provider: "openai",
      model: "gpt-4o-mini",
      statusCode: 200,
      durationMs: 640,
      timeToFirstTokenMs: 180,
      outcome: "ok",
      errorCode: null,
    },
    ...overrides,
  };
}

describe("trace-worker reliability", () => {
  it("handles duplicate delivery idempotently and reclaims stale un-ACKed events after recovery", async () => {
    const store = createMemoryTraceStore();
    const acked: string[] = [];
    const pending: StreamEntry[] = [];
    const fresh: StreamEntry[] = [
      { id: "1-0", payload: JSON.stringify(sampleEvent()) },
      { id: "2-0", payload: JSON.stringify(sampleEvent()) }, // duplicate eventId
    ];

    const queue: StreamQueueClient = {
      ensureGroup: () => Promise.resolve(),
      readNew: () => Promise.resolve(fresh.splice(0, fresh.length)),
      claimStale: () => Promise.resolve(pending.splice(0, pending.length)),
      ack: (id) => {
        acked.push(id);
        return Promise.resolve();
      },
    };

    const worker = new TraceWorker({ queue, store });
    await worker.init();
    await worker.runBatch();

    expect(acked).toEqual(["1-0", "2-0"]);
    expect(worker.getStats().inserted).toBe(1);
    expect(worker.getStats().duplicates).toBe(1);

    // Simulate a stopped worker leaving an un-ACKed message in PEL, then restarting.
    pending.push({
      id: "3-0",
      payload: JSON.stringify(
        sampleEvent({ eventId: "evt_3", requestId: "req_3" }),
      ),
    });
    await worker.runBatch();
    expect(worker.getStats().reclaimed).toBe(1);
    expect(acked).toContain("3-0");

    const stored = await store.getTrace("team_a", "Support", "req_3");
    expect(stored).not.toBeNull();
    expect(stored?.finalProvider).toBe("openai");
  });

  it("does NOT ACK messages when DB commit fails", async () => {
    const acked: string[] = [];
    const worker = new TraceWorker({
      queue: {
        ensureGroup: () => Promise.resolve(),
        readNew: () =>
          Promise.resolve([
            { id: "9-0", payload: JSON.stringify(sampleEvent()) },
          ]),
        claimStale: () => Promise.resolve([]),
        ack: (id) => {
          acked.push(id);
          return Promise.resolve();
        },
      },
      store: {
        upsertTraceEvent: () => Promise.reject(new Error("db_down")),
        listActivity: () => Promise.reject(new Error("unused")),
        getTrace: () => Promise.reject(new Error("unused")),
      },
    });

    await worker.runBatch();
    expect(acked).toEqual([]);
    expect(worker.getStats().failed).toBe(1);
  });
});
