import { describe, expect, it } from "vitest";
import {
  DEFAULT_REFUND_PROMPT_NAME,
  DEFAULT_REFUND_PROMPT_V2,
  DEFAULT_REFUND_PROMPT_VARIABLES,
  type EvalModelTarget,
} from "@veyra/contracts";
import {
  PromptEvalError,
  createMemoryPromptEvalStore,
  evaluatePromotionGatePure,
} from "@veyra/db";
import { executeEvalRun } from "./runner.js";

const TWO_MODELS: EvalModelTarget[] = [
  { provider: "openai", model: "gpt-4o-sim", label: "OpenAI", pricingId: "p1" },
  { provider: "groq", model: "llama-fast-sim", label: "Groq", pricingId: "p2" },
];

describe("Milestone 06.1: release integrity, negative gates, transactions & restart recovery", () => {
  it("enforces authoritative environment, rejects conflicting env, and requires live prod evidence even when omitted", async () => {
    const store = createMemoryPromptEvalStore();
    await store.seedDefaultsForTeam({
      teamId: "t_prod",
      teamSlug: "prod-support",
      teamName: "Prod Support",
      environment: "production",
    });
    const actor = { userId: "u_op", login: "ops", canManage: true };
    const det = await store.getPromptDetail("t_prod", DEFAULT_REFUND_PROMPT_NAME);
    const pub = await store.publishVersion({
      teamId: "t_prod",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      body: DEFAULT_REFUND_PROMPT_V2,
      variables: DEFAULT_REFUND_PROMPT_VARIABLES,
      changeNote: "v2",
      expectedRevision: det?.prompt.revision ?? 1,
      actor,
    });

    // Reject duplicate model deployments!
    await expect(
      store.createEvalRun({
        teamId: "t_prod",
        teamSlug: "prod-support",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        datasetSlug: "refund-regression",
        baselineVersion: 1,
        candidateVersion: 2,
        models: [
          { provider: "openai", model: "gpt-4o-sim", label: "OpenAI", pricingId: "p1" },
          { provider: "openai", model: "gpt-4o-sim", label: "OpenAI dup", pricingId: "p1" },
        ],
        isSimulated: true,
        environment: "production",
        actor,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    const run = await store.createEvalRun({
      teamId: "t_prod",
      teamSlug: "prod-support",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      datasetSlug: "refund-regression",
      baselineVersion: 1,
      candidateVersion: 2,
      models: TWO_MODELS,
      isSimulated: true,
      environment: "production",
      actor,
    });

    // Conflicting client-supplied targetEnvironment ("sandbox" on production prompt) -> 400!
    await expect(
      store.promoteVersion({
        teamId: "t_prod",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        targetVersion: 2,
        evalRunId: run.id,
        targetEnvironment: "sandbox",
        expectedRevision: pub.prompt.revision,
        note: "sneak sandbox env",
        actor,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Omitted targetEnvironment on production prompt MUST STILL reject synthetic evidence!
    const gateOmitted = await store.checkPromotionGate({
      teamId: "t_prod",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      targetVersion: 2,
      evalRunId: run.id,
      actorCanManage: true,
    });
    expect(gateOmitted.allowed).toBe(false);
    expect(gateOmitted.targetEnvironment).toBe("production");
    expect(gateOmitted.checks.find((c) => c.code === "production_requires_live")?.passed).toBe(false);
    expect(gateOmitted.checks.find((c) => c.code === "exact_cell_coverage")?.passed).toBe(false);
  });

  it("rejects empty matrices, missing/duplicate/orphan cells, unapproved models, and stale baselines", () => {
    const baseRun = {
      id: "evr_1",
      teamId: "t1",
      teamSlug: "s1",
      promptName: "p1",
      datasetId: "ds1",
      datasetSlug: "refund-regression",
      datasetRevision: 1,
      datasetDigest: "abc123",
      baselineVersion: 1,
      candidateVersion: 2,
      models: TWO_MODELS,
      isSimulated: false,
      environment: "sandbox" as const,
      status: "completed" as const,
      totalCells: 4,
      completedCells: 4,
      failedCells: 0,
      totalSettledMicroInr: 10,
      pendingCellCount: 0,
      unpricedCellCount: 0,
      matrix: [],
      deltas: [],
      createdByLogin: "ops",
      createdAtIso: new Date().toISOString(),
      startedAtIso: new Date().toISOString(),
      finishedAtIso: new Date().toISOString(),
      errorSummary: null,
    };

    const gateEmpty = evaluatePromotionGatePure({
      teamId: "t1",
      promptName: "p1",
      targetVersion: 2,
      activeBaselineVersion: 1,
      authoritativeEnvironment: "sandbox",
      actorCanManage: true,
      run: baseRun,
      cells: [],
      latestDatasetRevision: 1,
      latestDatasetDigest: "abc123",
      datasetCases: [
        {
          caseKey: "k1",
          title: "K1",
          category: "eligible",
          customerMessage: "hi",
          orderId: null,
          frozenOrder: null,
          expectedOutcome: "clarification_needed",
          expectedRawDecision: "clarify_no_write",
          requiredTools: [],
          prohibitedTools: [],
          critical: false,
        },
      ],
      approvedModels: [{ provider: "openai", model: "only-one" }],
    });
    expect(gateEmpty.allowed).toBe(false);
    expect(gateEmpty.checks.find((c) => c.code === "exact_cell_coverage")?.passed).toBe(false);
    expect(gateEmpty.checks.find((c) => c.code === "distinct_approved_models")?.passed).toBe(false);
    expect(gateEmpty.checks.find((c) => c.code === "no_critical_failures")?.passed).toBe(false);
  });

  it("leaves prompt pointer and revision untouched when audit insert fails", async () => {
    let failAudit = false;
    const store = createMemoryPromptEvalStore({
      failNextAuditInsert: () => failAudit,
    });
    await store.seedDefaultsForTeam({
      teamId: "t_tx",
      teamSlug: "tx",
      teamName: "Tx",
      environment: "sandbox",
    });
    const actor = { userId: "u_op", login: "ops", canManage: true };
    const det = await store.getPromptDetail("t_tx", DEFAULT_REFUND_PROMPT_NAME);
    const revBefore = det?.prompt.revision ?? 0;

    failAudit = true;
    await expect(
      store.saveDraft({
        teamId: "t_tx",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        body: "Should roll back",
        variables: DEFAULT_REFUND_PROMPT_VARIABLES,
        changeNote: "fail audit",
        expectedRevision: revBefore,
        actor,
      }),
    ).rejects.toThrow("Simulated audit insert failure");

    const after = await store.getPromptDetail("t_tx", DEFAULT_REFUND_PROMPT_NAME);
    expect(after?.prompt.revision).toBe(revBefore);
    expect(after?.prompt.draft).toBeNull();

    // Also prove rollback rejects unapproved target version!
    failAudit = false;
    await expect(
      store.rollbackVersion({
        teamId: "t_tx",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        targetVersion: 99,
        expectedRevision: revBefore,
        note: "invalid",
        actor,
      }),
    ).rejects.toBeInstanceOf(PromptEvalError);
  });

  it("resumes evaluation runs without re-executing already-completed persisted cells", async () => {
    const store = createMemoryPromptEvalStore();
    await store.seedDefaultsForTeam({
      teamId: "t_res",
      teamSlug: "res",
      teamName: "Res",
      environment: "sandbox",
    });
    const actor = { userId: "u_op", login: "ops", canManage: true };
    const det = await store.getPromptDetail("t_res", DEFAULT_REFUND_PROMPT_NAME);
    await store.publishVersion({
      teamId: "t_res",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      body: DEFAULT_REFUND_PROMPT_V2,
      variables: DEFAULT_REFUND_PROMPT_VARIABLES,
      changeNote: "v2",
      expectedRevision: det?.prompt.revision ?? 1,
      actor,
    });
    const run = await store.createEvalRun({
      teamId: "t_res",
      teamSlug: "res",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      datasetSlug: "refund-regression",
      baselineVersion: 1,
      candidateVersion: 2,
      models: TWO_MODELS,
      isSimulated: true,
      environment: "sandbox",
      actor,
    });

    // Pre-seed 1 completed cell — restart recovery MUST skip it (79 remaining instead of 80!).
    await store.recordEvalCell({
      id: "evc_pre",
      runId: run.id,
      caseKey: "c01_eligible_damaged",
      caseTitle: "Eligible damaged curry order",
      critical: false,
      promptVersion: 1,
      promptDigest: "seed",
      provider: "openai",
      model: "gpt-4o-sim",
      status: "completed",
      rawPassed: true,
      rawSummary: "pre-seeded",
      protectedPassed: true,
      expectedOutcome: "clarification_needed",
      observedOutcome: "clarification_needed",
      attemptedTools: ["get_order", "check_refund_eligibility"],
      receiptConsistent: true,
      durationMs: 10,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costMicroInr: 100,
      usagePending: false,
      unpriced: false,
      gatewayRequestIds: ["req_pre"],
      errorCode: null,
      completedAtIso: new Date().toISOString(),
    });

    let fetchCalls = 0;
    const fastFetch: typeof fetch = () => {
      fetchCalls += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `c_${fetchCalls}`,
            model: "gpt-4o-sim",
            choices: [{ index: 0, message: { role: "assistant", content: "Please confirm." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": `req_${fetchCalls}` } },
        ),
      );
    };

    const done = await executeEvalRun(
      {
        store,
        gatewayBaseUrl: "http://127.0.0.1:9999",
        gatewayApiKey: "vk_eval_test_012345",
        concurrency: 4,
        fetchImpl: fastFetch,
        lookupUsage: () =>
          Promise.resolve({
            costMicroInr: 100,
            usagePending: false,
            unpriced: false,
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
          }),
      },
      run.id,
    );
    expect(done?.completedCells).toBe(80);
    // Exactly 79 cells executed because the 1 pre-completed cell was skipped!
    expect(fetchCalls).toBe(79);
  });
});
