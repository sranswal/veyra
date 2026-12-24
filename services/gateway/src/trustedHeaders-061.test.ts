import { describe, expect, it } from "vitest";
import { createOpenAiAdapter } from "@veyra/provider-adapters";
import { buildGatewayServer } from "./server.js";
import { NonBlockingTraceBuffer } from "./traceBuffer.js";

describe("Milestone 06.1: trusted internal headers & eval-pin authorization", () => {
  it("rejects ordinary app API keys attempting x-veyra-eval-pin-model or x-veyra-prompt-* headers", async () => {
    const traceBuffer = new NonBlockingTraceBuffer({
      capacity: 16,
      publisher: { publish: () => Promise.resolve() },
    });

    const app = buildGatewayServer({
      authenticator: {
        authenticate: (key) => {
          if (key === "vk_app_ordinary_012345") {
            return Promise.resolve({
              keyId: "k_app",
              teamId: "t1",
              teamSlug: "support",
              teamName: "Support",
              environment: "sandbox",
              defaultProvider: "openai",
              defaultModel: "gpt-4o-sim",
              allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
              keyScopes: [],
            });
          }
          if (key === "vk_agent_scoped_012345") {
            return Promise.resolve({
              keyId: "k_agent",
              teamId: "t1",
              teamSlug: "support",
              teamName: "Support",
              environment: "sandbox",
              defaultProvider: "openai",
              defaultModel: "gpt-4o-sim",
              allowedModels: [{ provider: "openai", model: "gpt-4o-sim" }],
              keyScopes: ["prompt_agent"],
            });
          }
          return Promise.resolve(null);
        },
      },
      resolvePromptSnapshot: (_teamId, name, version) => {
        if (name === "refund-support" && version === 1) {
          return Promise.resolve({ contentDigest: "aabbccddeeff0011" });
        }
        return Promise.resolve(null);
      },
      adapters: {
        openai: createOpenAiAdapter({ apiKey: "syn", baseUrl: "http://127.0.0.1:9999/v1" }),
      },
      traceBuffer,
    });

    // Ordinary key attempting eval-pin -> 403!
    const r1 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: "Bearer vk_app_ordinary_012345",
        "x-veyra-eval-pin-model": "true",
      },
      payload: { model: "gpt-4o-sim", messages: [{ role: "user", content: "hi" }] },
    });
    expect(r1.statusCode).toBe(403);
    expect(r1.json<{ error: { code: string } }>().error.code).toBe("eval_pin_forbidden");

    // Ordinary key attempting trusted prompt metadata -> 403!
    const r2 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: "Bearer vk_app_ordinary_012345",
        "x-veyra-prompt-name": "refund-support",
        "x-veyra-prompt-version": "1",
        "x-veyra-prompt-digest": "aabbccddeeff0011",
      },
      payload: { model: "gpt-4o-sim", messages: [{ role: "user", content: "hi" }] },
    });
    expect(r2.statusCode).toBe(403);
    expect(r2.json<{ error: { code: string } }>().error.code).toBe("prompt_metadata_forbidden");

    // Scoped prompt_agent key with mismatched digest -> 403!
    const r3 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: "Bearer vk_agent_scoped_012345",
        "x-veyra-prompt-name": "refund-support",
        "x-veyra-prompt-version": "1",
        "x-veyra-prompt-digest": "deadbeefdeadbeef",
      },
      payload: { model: "gpt-4o-sim", messages: [{ role: "user", content: "hi" }] },
    });
    expect(r3.statusCode).toBe(403);
    expect(r3.json<{ error: { code: string } }>().error.code).toBe("prompt_metadata_mismatch");

    // Scoped prompt_agent key attempting eval-pin -> 403 (only eval_runner may pin!).
    const r4 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: "Bearer vk_agent_scoped_012345",
        "x-veyra-eval-pin-model": "true",
      },
      payload: { model: "gpt-4o-sim", messages: [{ role: "user", content: "hi" }] },
    });
    expect(r4.statusCode).toBe(403);
    expect(r4.json<{ error: { code: string } }>().error.code).toBe("eval_pin_forbidden");

    await app.close();
  });
});
