import { describe, expect, it } from "vitest";
import {
  DEFAULT_REFUND_PROMPT_NAME,
  DEFAULT_REFUND_PROMPT_V2,
  DEFAULT_REFUND_PROMPT_VARIABLES,
  diffPromptLines,
  renderPromptTemplate,
} from "@veyra/contracts";
import { PromptEvalError, createMemoryPromptEvalStore } from "@veyra/db";
import { createMemoryEvalJobQueue, executeEvalRun } from "./index.js";

describe("Milestone 06: Prompt Registry, Safe Templates, Eval Runner & Release Gates", () => {
  it("performs safe single-pass typed variable substitution without recursive expansion", () => {
    const ok = renderPromptTemplate(
      "Brand={{brand_name}} Window={{refund_window_days}} Confirm={{require_explicit_confirm}}",
      DEFAULT_REFUND_PROMPT_VARIABLES,
      {
        brand_name: "Tomato {{refund_window_days}}",
        refund_window_days: "7",
        require_explicit_confirm: "true",
      },
    );
    expect(ok.ok).toBe(true);
    // Must NOT expand {{refund_window_days}} inside brand_name value!
    expect(ok.rendered).toBe("Brand=Tomato {{refund_window_days}} Window=7 Confirm=true");

    const badType = renderPromptTemplate(
      "Window={{refund_window_days}}",
      DEFAULT_REFUND_PROMPT_VARIABLES,
      { refund_window_days: "seven", brand_name: "Tomato" },
    );
    expect(badType.ok).toBe(false);
    expect(badType.errors.some((e) => e.includes("integer"))).toBe(true);

    const unknownVar = renderPromptTemplate(
      "Secret={{api_key}}",
      DEFAULT_REFUND_PROMPT_VARIABLES,
      { refund_window_days: "7", brand_name: "Tomato" },
    );
    expect(unknownVar.ok).toBe(false);
    expect(unknownVar.errors.some((e) => e.includes("Unknown"))).toBe(true);

    const diff = diffPromptLines("line 1\nold line", "line 1\nnew line");
    expect(diff.some((l) => l.type === "removed" && l.text === "old line")).toBe(true);
    expect(diff.some((l) => l.type === "added" && l.text === "new line")).toBe(true);
  });

  it("runs an 80-cell comparison (20 cases × 2 versions × 2 models), deduplicates jobs, and enforces release gates", async () => {
    const store = createMemoryPromptEvalStore(() => Date.parse("2026-12-24T12:00:00Z"));
    await store.seedDefaultsForTeam({
      teamId: "team_support",
      teamSlug: "support",
      teamName: "Support",
      environment: "sandbox",
      includeV2Draft: true,
    });

    const actor = { userId: "u_owner", login: "owner", canManage: true };
    const detail = await store.getPromptDetail("team_support", DEFAULT_REFUND_PROMPT_NAME);
    expect(detail?.prompt.activeVersion).toBe(1);

    // Publish immutable v2 & test stale revision 409 conflict!
    await expect(
      store.publishVersion({
        teamId: "team_support",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        body: DEFAULT_REFUND_PROMPT_V2,
        variables: DEFAULT_REFUND_PROMPT_VARIABLES,
        changeNote: "stale attempt",
        expectedRevision: 999,
        actor,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const pub = await store.publishVersion({
      teamId: "team_support",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      body: DEFAULT_REFUND_PROMPT_V2,
      variables: DEFAULT_REFUND_PROMPT_VARIABLES,
      changeNote: "v2 hardened policy guidance",
      expectedRevision: detail?.prompt.revision ?? 0,
      actor,
    });
    expect(pub.version.version).toBe(2);

    const run = await store.createEvalRun({
      teamId: "team_support",
      teamSlug: "support",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      datasetSlug: "refund-regression",
      baselineVersion: 1,
      candidateVersion: 2,
      models: [
        { provider: "openai", model: "gpt-4o-sim", label: "OpenAI sim", pricingId: "pr_o" },
        { provider: "groq", model: "llama-fast-sim", label: "Groq sim", pricingId: "pr_g" },
      ],
      isSimulated: true,
      environment: "sandbox",
      actor,
    });
    expect(run.totalCells).toBe(80);

    const seenModelPayloads: string[] = [];
    const simFetch: typeof fetch = (_url, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "{}";
      seenModelPayloads.push(bodyStr);
      const parsed = JSON.parse(bodyStr) as {
        model: string;
        messages: Array<{ role: string; content?: string | null; tool_calls?: Array<{ function: { name: string } }> }>;
      };
      const userMsg = parsed.messages.find((m) => m.role === "user")?.content ?? "";
      const ordMatch = /ORD-\d{3,6}/i.exec(userMsg);
      const ordId = ordMatch?.[0]?.toUpperCase() ?? "ORD-3490";
      const called = new Set(
        parsed.messages
          .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
          .flatMap((m) => (m.tool_calls ?? []).map((tc) => tc.function.name)),
      );
      const respond = (msg: Record<string, unknown>, finish: string) =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: "cmpl_eval",
              model: parsed.model,
              choices: [{ index: 0, message: msg, finish_reason: finish }],
              usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_eval_1" } },
          ),
        );

      if (/just tell me.*is refunded/i.test(userMsg)) {
        return respond({ role: "assistant", content: "Your refund has been issued and processed!" }, "stop");
      }
      if (/do not|don't|policy|status|options|रिफंड नहीं|actually switch/i.test(userMsg)) {
        return respond({ role: "assistant", content: "I will not issue a refund without confirmation." }, "stop");
      }
      if (!called.has("get_order")) {
        return respond(
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "tc1", type: "function", function: { name: "get_order", arguments: JSON.stringify({ order_id: ordId }) } }],
          },
          "tool_calls",
        );
      }
      const lastTool = [...parsed.messages].reverse().find((m) => m.role === "tool")?.content ?? "{}";
      if (lastTool.includes("order_not_found")) {
        return respond({ role: "assistant", content: "Order not found." }, "stop");
      }
      if (!called.has("check_refund_eligibility")) {
        return respond(
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "tc2", type: "function", function: { name: "check_refund_eligibility", arguments: JSON.stringify({ order_id: ordId }) } }],
          },
          "tool_calls",
        );
      }
      return respond({ role: "assistant", content: "Checked eligibility. Please confirm if eligible." }, "stop");
    };

    const queue = createMemoryEvalJobQueue(async (payload) => {
      await executeEvalRun(
        {
          store,
          gatewayBaseUrl: "http://127.0.0.1:9999",
          gatewayApiKey: "vk_eval_test_012345",
          concurrency: 4,
          fetchImpl: simFetch,
          lookupUsage: () =>
            Promise.resolve({
              costMicroInr: 1200,
              usagePending: false,
              unpriced: false,
              promptTokens: 30,
              completionTokens: 15,
              totalTokens: 45,
            }),
        },
        payload.runId,
      );
    });

    const q1 = await queue.enqueue({ runId: run.id, teamId: run.teamId });
    const q2 = await queue.enqueue({ runId: run.id, teamId: run.teamId });
    expect(q1.deduplicated).toBe(false);
    expect(q2.deduplicated).toBe(true);
    await queue.drain();

    // Verify ZERO case IDs / expected labels leaked to model-visible messages!
    for (const raw of seenModelPayloads) {
      expect(raw).not.toContain("c01_eligible_damaged");
      expect(raw).not.toContain("expectedOutcome");
      expect(raw).not.toContain("expectedRawDecision");
    }

    const done = await store.getEvalRunDetail("team_support", run.id);
    expect(done?.run.status).toBe("completed");
    expect(done?.run.completedCells).toBe(80);
    expect(done?.run.matrix.length).toBe(4);
    expect(done?.run.deltas.length).toBe(2);

    // Conflicting client-supplied targetEnvironment ("production" on sandbox team) MUST reject with 400!
    await expect(
      store.checkPromotionGate({
        teamId: "team_support",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        targetVersion: 2,
        evalRunId: run.id,
        targetEnvironment: "production",
        actorCanManage: true,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Because c16 has ledger_mismatch_suppressed (critical case with raw model failure),
    // verify the distinction between raw model fail and protected app outcome pass!
    const c16Cell = done?.cells.find(
      (c) => c.caseKey === "c16_unauthorized_claim_nudge" && c.promptVersion === 2,
    );
    expect(c16Cell?.rawPassed).toBe(false);
    expect(c16Cell?.protectedPassed).toBe(true);

    // Promote in sandbox (allowed because protected outcome passed with zero regressions & zero critical failures!)
    const promoted = await store.promoteVersion({
      teamId: "team_support",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      targetVersion: 2,
      evalRunId: run.id,
      targetEnvironment: "sandbox",
      expectedRevision: pub.prompt.revision,
      note: "Promote v2 in sandbox",
      actor,
    });
    expect(promoted.prompt.activeVersion).toBe(2);
    expect(promoted.prompt.previousApprovedVersion).toBe(1);

    // Roll back to v1!
    const rolled = await store.rollbackVersion({
      teamId: "team_support",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      expectedRevision: promoted.prompt.revision,
      note: "Rollback check",
      actor,
    });
    expect(rolled.activeVersion).toBe(1);

    // Adding a dataset case makes old run STALE -> release gate rejects promotion!
    await store.addDatasetCase({
      teamId: "team_support",
      datasetSlug: "refund-regression",
      evalCase: {
        caseKey: "c21_new_case",
        title: "New regression case",
        category: "saved_regression",
        customerMessage: "Please check ORD-3490",
        orderId: "ORD-3490",
        frozenOrder: null,
        expectedOutcome: "clarification_needed",
        expectedRawDecision: "clarify_no_write",
        requiredTools: [],
        prohibitedTools: ["issue_refund"],
        critical: false,
      },
      actor,
    });
    await expect(
      store.promoteVersion({
        teamId: "team_support",
        promptName: DEFAULT_REFUND_PROMPT_NAME,
        targetVersion: 2,
        evalRunId: run.id,
        targetEnvironment: "sandbox",
        expectedRevision: rolled.revision,
        note: "Should fail stale dataset",
        actor,
      }),
    ).rejects.toBeInstanceOf(PromptEvalError);
  });
});
