import { describe, expect, it } from "vitest";
import {
  DEFAULT_REFUND_PROMPT_NAME,
  DEFAULT_REFUND_PROMPT_V2,
  DEFAULT_REFUND_PROMPT_VARIABLES,
} from "@veyra/contracts";
import {
  createMemoryMockOrderStore,
  createMemoryPromptEvalStore,
} from "@veyra/db";
import { createRefundAgentRuntime } from "./runtime.js";

describe("Milestone 06.1: refund-agent startup factory & prompt registry pinning", () => {
  it("refuses production startup without database or prompt registry resolver", () => {
    expect(() =>
      createRefundAgentRuntime({
        teamId: "t1",
        gatewayBaseUrl: "http://127.0.0.1:3001",
        gatewayApiKey: "vk_test_0123456789",
        isProduction: true,
      }),
    ).toThrow(/DATABASE_URL/i);

    expect(() =>
      createRefundAgentRuntime({
        orderStore: createMemoryMockOrderStore(),
        teamId: "t1",
        gatewayBaseUrl: "http://127.0.0.1:3001",
        gatewayApiKey: "vk_test_0123456789",
        isProduction: true,
      }),
    ).toThrow(/prompt registry resolver/i);
  });

  it("pins v1 -> promotes v2 -> rolls back v1 through createRefundAgentRuntime", async () => {
    const promptStore = createMemoryPromptEvalStore();
    await promptStore.seedDefaultsForTeam({
      teamId: "t_rt",
      teamSlug: "rt",
      teamName: "Runtime",
      environment: "sandbox",
    });
    const actor = { userId: "u_op", login: "ops", canManage: true };
    const det = await promptStore.getPromptDetail("t_rt", DEFAULT_REFUND_PROMPT_NAME);
    const pub = await promptStore.publishVersion({
      teamId: "t_rt",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      body: DEFAULT_REFUND_PROMPT_V2,
      variables: DEFAULT_REFUND_PROMPT_VARIABLES,
      changeNote: "v2",
      expectedRevision: det?.prompt.revision ?? 1,
      actor,
    });

    const app = createRefundAgentRuntime({
      orderStore: createMemoryMockOrderStore(),
      promptEvalStore: promptStore,
      teamId: "t_rt",
      gatewayBaseUrl: "http://127.0.0.1:3001",
      gatewayApiKey: "vk_test_0123456789",
      isProduction: false,
      simulationMode: true,
    });

    const newSess = async () => {
      const r = await app.inject({ method: "GET", url: "/sandbox/api/session" });
      expect(r.statusCode).toBe(200);
      const cookie = (r.headers["set-cookie"] as string).split(";")[0] ?? "";
      return { cookie, data: r.json<{ promptVersion: string }>() };
    };

    const sessA = await newSess();
    expect(sessA.data.promptVersion).toBe("v1");

    // Promote v2 via a complete real-shape run in memory store.
    const ds = await promptStore.getDatasetDetail("t_rt", "refund-regression");
    const run = await promptStore.createEvalRun({
      teamId: "t_rt",
      teamSlug: "rt",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      datasetSlug: "refund-regression",
      baselineVersion: 1,
      candidateVersion: 2,
      models: [
        { provider: "openai", model: "m1", label: "M1", pricingId: "p1" },
        { provider: "groq", model: "m2", label: "M2", pricingId: "p2" },
      ],
      isSimulated: true,
      environment: "sandbox",
      actor,
    });
    for (const v of [1, 2]) {
      for (const m of run.models) {
        for (const c of ds?.revision.cases ?? []) {
          await promptStore.recordEvalCell({
            id: `evc_${v}_${m.provider}_${c.caseKey}`,
            runId: run.id,
            caseKey: c.caseKey,
            caseTitle: c.title,
            critical: c.critical,
            promptVersion: v,
            promptDigest: "d",
            provider: m.provider,
            model: m.model,
            status: "completed",
            rawPassed: true,
            rawSummary: "ok",
            protectedPassed: true,
            expectedOutcome: c.expectedOutcome,
            observedOutcome: c.expectedOutcome,
            attemptedTools: [],
            receiptConsistent: true,
            durationMs: 10,
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            costMicroInr: 10,
            usagePending: false,
            unpriced: false,
            gatewayRequestIds: ["r1"],
            errorCode: null,
            completedAtIso: new Date().toISOString(),
          });
        }
      }
    }
    await promptStore.finalizeEvalRun(run.id, "completed");
    const promoted = await promptStore.promoteVersion({
      teamId: "t_rt",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      targetVersion: 2,
      evalRunId: run.id,
      expectedRevision: pub.prompt.revision,
      note: "promote v2",
      actor,
    });

    const sessB = await newSess();
    expect(sessB.data.promptVersion).toBe("v2");
    const sessAAfter = (
      await app.inject({ method: "GET", url: "/sandbox/api/session", headers: { cookie: sessA.cookie } })
    ).json<{ promptVersion: string }>();
    expect(sessAAfter.promptVersion).toBe("v1");

    await promptStore.rollbackVersion({
      teamId: "t_rt",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      expectedRevision: promoted.prompt.revision,
      note: "rollback to v1",
      actor,
    });
    const sessC = await newSess();
    expect(sessC.data.promptVersion).toBe("v1");

    await app.close();
  });
});
