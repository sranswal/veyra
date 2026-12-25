import { describe, expect, it } from "vitest";
import { buildEvalModelsFromEnv, createControlPlaneBootstrap } from "./bootstrap.js";

describe("Milestone 07 Phase 0: control-plane bootstrap wiring", () => {
  it("builds approved evalModels from env and wires configured vs unconfigured BullMQ branches", async () => {
    const models = buildEvalModelsFromEnv({
      OPENAI_MODEL: "gpt-4o-mini",
      GROQ_MODEL: "llama-3.1-8b-instant",
    });
    expect(models.length).toBe(2);

    const fakePool = {
      query: () => Promise.resolve({ rows: [], rowCount: 0 }),
      connect: () => Promise.reject(new Error("unused")),
      end: () => Promise.resolve(),
    };

    // Unconfigured branch: no REDIS_URL -> evalQueue is null!
    const uncfg = createControlPlaneBootstrap(
      {
        databaseUrl: "postgres://unused",
        host: "127.0.0.1",
        port: 0,
        isProduction: false,
        devAuthEnabled: false,
        devTeamSlug: "support",
        configuredProviders: ["openai", "groq"],
        evalModels: models,
      },
      { pool: fakePool },
    );
    expect(uncfg.evalQueue).toBeNull();
    await uncfg.close();

    // Configured branch: REDIS_URL + createEvalQueue -> producer wired and closed on shutdown!
    let closed = false;
    const cfg = createControlPlaneBootstrap(
      {
        databaseUrl: "postgres://unused",
        redisUrl: "redis://127.0.0.1:6379",
        host: "127.0.0.1",
        port: 0,
        isProduction: false,
        devAuthEnabled: false,
        devTeamSlug: "support",
        configuredProviders: ["openai", "groq"],
        evalModels: models,
        evalQueuePrefix: "veyra-test",
      },
      {
        pool: fakePool,
        createEvalQueue: ({ prefix }) => {
          expect(prefix).toBe("veyra-test");
          return {
            enqueue: (p) => Promise.resolve({ jobId: p.runId, deduplicated: false }),
            cancel: () => Promise.resolve(),
            close: () => {
              closed = true;
              return Promise.resolve();
            },
          };
        },
      },
    );
    expect(cfg.evalQueue).not.toBeNull();
    await cfg.close();
    expect(closed).toBe(true);
  });
});
