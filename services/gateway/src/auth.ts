import {
  computeKeyDigest,
  type AllowedModelEntry,
  type AuthenticatedKeyRecord,
} from "@veyra/db";
import type { Pool } from "pg";

export interface KeyAuthenticator {
  authenticate(rawKey: string): Promise<AuthenticatedKeyRecord | null>;
}

export function extractBearerToken(
  authorizationHeader: string | undefined,
): string | null {
  if (!authorizationHeader) return null;
  const parts = authorizationHeader.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const [scheme, token] = parts;
  if (!scheme || scheme.toLowerCase() !== "bearer" || !token) return null;
  if (token.length < 8) return null;
  return token;
}

interface AuthQueryRow {
  key_id: string;
  team_id: string;
  team_slug: string;
  team_name: string;
  environment: string;
  default_provider: AuthenticatedKeyRecord["defaultProvider"];
  default_model: string;
  policy: NonNullable<AuthenticatedKeyRecord["policy"]>;
  allowed_models: AllowedModelEntry[];
  rpm_limit: number | null;
  token_budget: number | null;
  budget_micro_inr: string | null;
  blocked_topics: string[];
  expires_at: Date | null;
  key_scopes?: unknown;
}

function parseKeyScopes(raw: unknown): Array<"eval_runner" | "prompt_agent"> {
  if (!Array.isArray(raw)) return [];
  const out: Array<"eval_runner" | "prompt_agent"> = [];
  for (const item of raw as unknown[]) {
    if (item === "eval_runner" || item === "prompt_agent") out.push(item);
  }
  return out;
}

export function createPostgresKeyAuthenticator(
  pool: Pool,
  pepper: string,
): KeyAuthenticator {
  return {
    async authenticate(rawKey: string): Promise<AuthenticatedKeyRecord | null> {
      const digest = computeKeyDigest(rawKey, pepper);
      const res = await pool.query<AuthQueryRow>(
        `SELECT
           k.id AS key_id,
           k.key_scopes,
           t.id AS team_id,
           t.slug AS team_slug,
           t.name AS team_name,
           t.environment,
           COALESCE(k.rpm_limit, t.rpm_limit) AS rpm_limit,
           t.token_budget,
           t.budget_micro_inr,
           t.blocked_topics,
           t.expires_at,
           r.default_provider,
           r.default_model,
           r.policy,
           r.allowed_models
         FROM api_keys k
         INNER JOIN teams t ON t.id = k.team_id
         INNER JOIN route_snapshots r
           ON r.team_id = t.id AND r.route_key = 'default' AND r.is_active = true
         WHERE k.key_digest = $1
           AND k.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > now())
         ORDER BY r.version DESC
         LIMIT 1`,
        [digest],
      );
      const row = res.rows[0];
      if (!row) return null;

      // Best-effort nonblocking last_used_at update
      void pool
        .query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [
          row.key_id,
        ])
        .catch(() => {
          // Ignore non-critical telemetry update error.
        });

      return {
        keyId: row.key_id,
        teamId: row.team_id,
        teamSlug: row.team_slug,
        teamName: row.team_name,
        environment: row.environment,
        defaultProvider: row.default_provider,
        defaultModel: row.default_model,
        policy: row.policy,
        allowedModels: row.allowed_models,
        rpmLimit: row.rpm_limit,
        tokenBudget: row.token_budget,
        budgetMicroInr:
          row.budget_micro_inr === null ? null : Number(row.budget_micro_inr),
        blockedTopics: row.blocked_topics,
        expiresAtIso: row.expires_at ? row.expires_at.toISOString() : null,
        keyScopes: parseKeyScopes(row.key_scopes),
      };
    },
  };
}
