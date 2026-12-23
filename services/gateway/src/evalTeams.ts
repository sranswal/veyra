import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  generateApiKey,
  type AllowedModelEntry,
  type AuthenticatedKeyRecord,
} from "@veyra/db";
import type { Clock } from "./clock.js";
import { inrToMicroInr } from "./accounting.js";

export interface EvalTeamInput {
  rpm?: number | undefined;
  budgetInr?: number | undefined;
  blockedTopics?: string[] | undefined;
}

export interface EvalTeamResult {
  apiKey: string;
  teamId: string;
  teamSlug: string;
  expiresAtIso: string;
  rpmLimit: number | null;
  budgetMicroInr: number | null;
  blockedTopics: string[];
}

export interface EvalTeamProvisioner {
  createEvalTeam(input: EvalTeamInput): Promise<EvalTeamResult>;
}

const DEFAULT_EVAL_TTL_MS = 24 * 60 * 60 * 1000;

export function createMemoryEvalTeamProvisioner(options: {
  clock: Clock;
  pepper: string;
  allowedModels: readonly AllowedModelEntry[];
  registerIdentity: (rawKey: string, identity: AuthenticatedKeyRecord) => void;
}): EvalTeamProvisioner {
  return {
    createEvalTeam(input) {
      const primary = options.allowedModels[0];
      if (!primary) {
        throw new Error("No providers configured for evaluation team route.");
      }
      const id = randomUUID();
      const slug = `eval-${id.slice(0, 8)}`;
      const generated = generateApiKey(slug, options.pepper);
      const expiresAtIso = new Date(
        options.clock.now() + DEFAULT_EVAL_TTL_MS,
      ).toISOString();
      const rpmLimit = input.rpm ?? null;
      const budgetMicroInr =
        input.budgetInr !== undefined ? inrToMicroInr(input.budgetInr) : null;
      const blockedTopics = input.blockedTopics ?? [];

      options.registerIdentity(generated.rawKey, {
        keyId: `key_${id}`,
        teamId: `team_${id}`,
        teamSlug: slug,
        teamName: `Eval ${slug}`,
        environment: "sandbox",
        defaultProvider: primary.provider,
        defaultModel: primary.model,
        policy: "default",
        allowedModels: options.allowedModels,
        rpmLimit,
        tokenBudget: null,
        budgetMicroInr,
        blockedTopics,
        expiresAtIso,
      });

      return Promise.resolve({
        apiKey: generated.rawKey,
        teamId: `team_${id}`,
        teamSlug: slug,
        expiresAtIso,
        rpmLimit,
        budgetMicroInr,
        blockedTopics,
      });
    },
  };
}

export function createPostgresEvalTeamProvisioner(options: {
  pool: Pool;
  clock: Clock;
  pepper: string;
  allowedModels: readonly AllowedModelEntry[];
}): EvalTeamProvisioner {
  return {
    async createEvalTeam(input) {
      const primary = options.allowedModels[0];
      if (!primary) {
        throw new Error("No providers configured for evaluation team route.");
      }
      const id = randomUUID();
      const teamId = `team_${id}`;
      const slug = `eval-${id.slice(0, 8)}`;
      const generated = generateApiKey(slug, options.pepper);
      const expiresAtIso = new Date(
        options.clock.now() + DEFAULT_EVAL_TTL_MS,
      ).toISOString();
      const rpmLimit = input.rpm ?? null;
      const budgetMicroInr =
        input.budgetInr !== undefined ? inrToMicroInr(input.budgetInr) : null;
      const blockedTopics = input.blockedTopics ?? [];

      const client = await options.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO teams (
            id, slug, name, environment, rpm_limit, budget_micro_inr, blocked_topics, expires_at, is_eval_team
          ) VALUES ($1, $2, $3, 'sandbox', $4, $5, $6::jsonb, $7, true)`,
          [
            teamId,
            slug,
            `Eval ${slug}`,
            rpmLimit,
            budgetMicroInr,
            JSON.stringify(blockedTopics),
            expiresAtIso,
          ],
        );
        await client.query(
          `INSERT INTO api_keys (id, team_id, key_prefix, key_digest, label)
           VALUES ($1, $2, $3, $4, 'Eval team key')`,
          [`key_${id}`, teamId, generated.keyPrefix, generated.keyDigest],
        );
        await client.query(
          `INSERT INTO route_snapshots (
            id, team_id, route_key, version, default_provider, default_model, policy, allowed_models, is_active
          ) VALUES ($1, $2, 'default', 1, $3, $4, 'default', $5::jsonb, true)`,
          [
            randomUUID(),
            teamId,
            primary.provider,
            primary.model,
            JSON.stringify(options.allowedModels),
          ],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }

      return {
        apiKey: generated.rawKey,
        teamId,
        teamSlug: slug,
        expiresAtIso,
        rpmLimit,
        budgetMicroInr,
        blockedTopics,
      };
    },
  };
}
