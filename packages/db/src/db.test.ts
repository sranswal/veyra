import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseAndNormalizeTraceEvent,
  type TraceEventV1,
  type TraceEventV2,
} from "@veyra/contracts";
import { loadRootEnv } from "./env.js";
import { createMemoryTraceStore } from "./repository.js";
import {
  parseProvisionArgs,
  runProvisioning,
  type LocalSecretsFile,
} from "./cli/provision.js";

describe("02.1 env loader and provisioning hardening", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads root .env with allowlist and lets exported variables take precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "veyra-env-test-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(
      join(dir, ".env"),
      "DATABASE_URL=postgres://from-file\nOPENAI_API_KEY=sk-from-file\nREDIS_URL=redis://from-file\n",
    );

    const targetEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: "postgres://exported-wins",
    };
    const res = loadRootEnv({
      startDir: dir,
      targetEnv,
      allowKeys: ["DATABASE_URL", "REDIS_URL"],
    });

    expect(res.loadedKeys).toEqual(["REDIS_URL"]);
    expect(targetEnv.DATABASE_URL).toBe("postgres://exported-wins");
    expect(targetEnv.REDIS_URL).toBe("redis://from-file");
    expect(targetEnv.OPENAI_API_KEY).toBeUndefined();
  });

  it("validates --rotate before any DB mutation", () => {
    expect(() => parseProvisionArgs(["--rotate"])).toThrow(/requires a team slug/);
    expect(() => parseProvisionArgs(["--rotate", "unknown"])).toThrow(/Unknown team slug/);
    expect(parseProvisionArgs(["--rotate", "support"])).toEqual({
      rotateSlug: "support",
    });
    expect(parseProvisionArgs([])).toEqual({});
  });

  it("provisions idempotently, preserves other team's key on rotate, and refuses silent rotation of missing secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "veyra-prov-test-"));
    tempDirs.push(dir);
    const secretsPath = join(dir, "local-keys.json");

    const teams = new Map<string, string>();
    const activeKeys = new Map<string, { id: string; prefix: string }>();
    let seq = 0;

    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
          return Promise.resolve({ rows: [], rowCount: 0 });
        }
        if (sql.includes("INSERT INTO teams")) {
          const slug = String(params?.[1]);
          let id = teams.get(slug);
          if (!id) {
            seq += 1;
            id = `team_${seq}`;
            teams.set(slug, id);
          }
          return Promise.resolve({ rows: [{ id }], rowCount: 1 });
        }
        if (sql.includes("INSERT INTO route_snapshots")) {
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes("SELECT id, key_prefix FROM api_keys")) {
          const teamId = String(params?.[0]);
          const found = activeKeys.get(teamId);
          return Promise.resolve({
            rows: found ? [{ id: found.id, key_prefix: found.prefix }] : [],
            rowCount: found ? 1 : 0,
          });
        }
        if (sql.includes("UPDATE api_keys SET revoked_at")) {
          const id = String(params?.[0]);
          for (const [t, k] of activeKeys.entries()) {
            if (k.id === id) activeKeys.delete(t);
          }
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes("INSERT INTO api_keys")) {
          const id = String(params?.[0]);
          const teamId = String(params?.[1]);
          const prefix = String(params?.[2]);
          activeKeys.set(teamId, { id, prefix });
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
    };

    const opts = {
      client: fakeClient as unknown as Parameters<typeof runProvisioning>[0]["client"],
      pepper: "0123456789abcdef0123456789abcdef",
      allowedModels: [{ provider: "openai" as const, model: "gpt-test" }],
      secretsPath,
    };

    const first = await runProvisioning(opts);
    expect(first.provisioned).toEqual(["support", "payments"]);
    const firstFile = JSON.parse(readFileSync(secretsPath, "utf8")) as LocalSecretsFile;
    const paymentsKeyBefore = firstFile.keys.payments?.apiKey;
    const supportKeyBefore = firstFile.keys.support?.apiKey;

    // Re-running without --rotate must NOT mint new keys
    const second = await runProvisioning(opts);
    expect(second.provisioned).toEqual([]);
    expect(second.keptExisting).toEqual(["support", "payments"]);

    // Rotating support preserves payments key
    const rotated = await runProvisioning({ ...opts, rotateSlug: "support" });
    expect(rotated.rotated).toEqual(["support"]);
    expect(rotated.keptExisting).toEqual(["payments"]);
    const afterFile = JSON.parse(readFileSync(secretsPath, "utf8")) as LocalSecretsFile;
    expect(afterFile.keys.payments?.apiKey).toBe(paymentsKeyBefore);
    expect(afterFile.keys.support?.apiKey).not.toBe(supportKeyBefore);

    // Deleting secrets file refuses silent rotation
    rmSync(secretsPath);
    await expect(runProvisioning(opts)).rejects.toThrow(/missing from/);
  });
});

describe("03A multi-attempt trace cardinality and v1 compatibility", () => {
  it("normalizes legacy v1 events with 0 or 1 attempt and preserves ordered v2 attempts", async () => {
    const v1NoAttempt: TraceEventV1 = {
      schemaVersion: 1,
      eventId: "evt_v1_0",
      requestId: "req_v1_0",
      teamId: "t1",
      teamSlug: "support",
      route: "/v1/chat/completions",
      environment: "local",
      requestedModel: "auto",
      routingPolicy: "default",
      startedAtIso: "2026-06-12T08:00:00Z",
      finishedAtIso: "2026-06-12T08:00:00Z",
      totalDurationMs: 12,
      gatewayStatus: "error",
      finishReason: null,
      errorCode: "invalid_request_body",
      streamed: false,
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      costMicroInr: null,
      usagePending: true,
      attempt: null,
    };

    const normalized = parseAndNormalizeTraceEvent(v1NoAttempt);
    expect(normalized?.schemaVersion).toBe(2);
    expect(normalized?.attempts).toEqual([]);
    expect(normalized?.finalProvider).toBeNull();

    const v2Multi: TraceEventV2 = {
      schemaVersion: 2,
      eventId: "evt_v2_1",
      requestId: "req_v2_1",
      teamId: "t1",
      teamSlug: "support",
      route: "/v1/chat/completions",
      environment: "local",
      requestedModel: "auto",
      routingPolicy: "default",
      routingReason: "Fallback succeeded after primary 503.",
      startedAtIso: "2026-06-12T08:05:00Z",
      finishedAtIso: "2026-06-12T08:05:02Z",
      totalDurationMs: 1420,
      gatewayStatus: "delivered",
      finishReason: "stop",
      errorCode: null,
      streamed: true,
      usedFallback: true,
      finalProvider: "groq",
      cacheDecision: "bypassed_disabled",
      cacheEligible: false,
      redactionCounts: {},
      promptTokens: 20,
      completionTokens: 10,
      totalTokens: 30,
      costMicroInr: null,
      usagePending: true,
      // Deliberately out of order to verify deterministic ordinal sorting.
      attempts: [
        {
          attemptId: "att_2",
          ordinal: 2,
          provider: "groq",
          model: "llama-3.3-70b",
          statusCode: 200,
          durationMs: 1010,
          timeToFirstTokenMs: 180,
          outcome: "ok",
          errorCode: null,
          isFallback: true,
          synthetic: false,
        },
        {
          attemptId: "att_1",
          ordinal: 1,
          provider: "openai",
          model: "gpt-4o-mini",
          statusCode: 503,
          durationMs: 410,
          timeToFirstTokenMs: null,
          outcome: "transient_error",
          errorCode: "chaos_injected_failure",
          isFallback: false,
          synthetic: true,
        },
      ],
    };

    const store = createMemoryTraceStore();
    expect((await store.upsertTraceEvent(v1NoAttempt)).inserted).toBe(true);
    expect((await store.upsertTraceEvent(v2Multi)).inserted).toBe(true);
    // Duplicate delivery is ignored cleanly
    expect((await store.upsertTraceEvent(v2Multi)).inserted).toBe(false);

    const activity = await store.listActivity("t1", {
      name: "Support",
      environment: "local",
    });
    // One request per observation regardless of attempt count!
    expect(activity.requests).toHaveLength(2);
    const detail = await store.getTrace("t1", "Support", "req_v2_1");
    expect(detail?.attempts.map((a) => `${a.ordinal}:${a.provider}`)).toEqual([
      "1:openai",
      "2:groq",
    ]);
    expect(detail?.attempts[0]?.synthetic).toBe(true);
  });
});
