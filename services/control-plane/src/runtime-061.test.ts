import { describe, expect, it } from "vitest";
import {
  DEFAULT_REFUND_PROMPT_NAME,
  DEFAULT_REFUND_PROMPT_V2,
  DEFAULT_REFUND_PROMPT_VARIABLES,
} from "@veyra/contracts";
import {
  createMemoryPromptEvalStore,
  createMemoryTraceStore,
} from "@veyra/db";
import { createControlPlaneRuntime } from "./runtime.js";

describe("Milestone 06.1: control-plane runtime factory wiring", () => {
  it("wires promptEvalStore and returns 503 eval_dispatch_unavailable when queue dispatch is omitted", async () => {
    const promptEvalStore = createMemoryPromptEvalStore();
    await promptEvalStore.seedDefaultsForTeam({
      teamId: "team_support",
      teamSlug: "support",
      teamName: "Support",
      environment: "sandbox",
    });
    const actor = { userId: "u_op", login: "ops", canManage: true };
    const det = await promptEvalStore.getPromptDetail("team_support", DEFAULT_REFUND_PROMPT_NAME);
    await promptEvalStore.publishVersion({
      teamId: "team_support",
      promptName: DEFAULT_REFUND_PROMPT_NAME,
      body: DEFAULT_REFUND_PROMPT_V2,
      variables: DEFAULT_REFUND_PROMPT_VARIABLES,
      changeNote: "v2",
      expectedRevision: det?.prompt.revision ?? 1,
      actor,
    });

    const fakePool = {
      query: (sql: string) => {
        if (sql.includes("FROM teams")) {
          return Promise.resolve({
            rows: [{ id: "team_support", slug: "support", name: "Support", environment: "sandbox" }],
            rowCount: 1,
          });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
      connect: () => Promise.reject(new Error("connect not used in injected test")),
    };

    const app = createControlPlaneRuntime({
      pool: fakePool as unknown as Parameters<typeof createControlPlaneRuntime>[0]["pool"],
      isProduction: false,
      devAuthEnabled: true,
      devTeamSlug: "support",
      configuredProviders: ["openai", "groq"],
      stores: {
        store: createMemoryTraceStore(),
        promptEvalStore,
      },
    });

    const listRes = await app.inject({
      method: "GET",
      url: "/api/prompts",
      remoteAddress: "127.0.0.1",
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json<{ prompts: Array<{ name: string }> }>().prompts[0]?.name).toBe(
      DEFAULT_REFUND_PROMPT_NAME,
    );

    // Must return explicit 503 eval_dispatch_unavailable — NEVER a dead 202!
    const evalRes = await app.inject({
      method: "POST",
      url: `/api/teams/support/prompts/${DEFAULT_REFUND_PROMPT_NAME}/eval-runs`,
      remoteAddress: "127.0.0.1",
      payload: {
        datasetSlug: "refund-regression",
        baselineVersion: 1,
        candidateVersion: 2,
      },
    });
    expect(evalRes.statusCode).toBe(503);
    expect(evalRes.json<{ error: { code: string } }>().error.code).toBe(
      "eval_dispatch_unavailable",
    );

    await app.close();
  });
});
