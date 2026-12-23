import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import type { ProviderId } from "@veyra/contracts";
import { findWorkspaceRoot, loadRootEnv } from "../env.js";
import { generateApiKey } from "../keys.js";
import type { AllowedModelEntry } from "../schema.js";

export const DEFAULT_TEAMS = [
  { slug: "support", name: "Support" },
  { slug: "payments", name: "Payments" },
] as const;

export interface LocalSecretsFile {
  warning: string;
  generatedAt: string;
  keys: Record<
    string,
    { teamId: string; keyPrefix: string; apiKey: string }
  >;
}

export interface ProvisionArgs {
  rotateSlug?: string;
}

export function parseProvisionArgs(argv: readonly string[]): ProvisionArgs {
  const rotateIndex = argv.indexOf("--rotate");
  if (rotateIndex === -1) {
    return {};
  }
  const slug = argv[rotateIndex + 1]?.trim();
  if (!slug || slug.startsWith("-")) {
    throw new Error(
      "Flag --rotate requires a team slug (e.g. --rotate support or --rotate payments).",
    );
  }
  const known = DEFAULT_TEAMS.some((t) => t.slug === slug);
  if (!known) {
    throw new Error(
      `Unknown team slug "${slug}". Allowed slugs: ${DEFAULT_TEAMS.map((t) => t.slug).join(", ")}.`,
    );
  }
  return { rotateSlug: slug };
}

export function getSecretsFilePath(startDir?: string): string {
  const override = process.env.VEYRA_SECRETS_FILE?.trim();
  if (override) {
    return resolve(override);
  }
  const root = findWorkspaceRoot(
    startDir ?? dirname(fileURLToPath(import.meta.url)),
  );
  return resolve(root, ".secrets", "local-keys.json");
}

function readExistingSecrets(filePath: string): LocalSecretsFile | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "keys" in parsed &&
      typeof parsed.keys === "object" &&
      parsed.keys !== null
    ) {
      return parsed as LocalSecretsFile;
    }
  } catch {
    throw new Error(
      `Existing secrets file at ${filePath} is unreadable or corrupted. Recover or remove it manually before rotating.`,
    );
  }
  return null;
}

function writeSecretsAtomic(filePath: string, data: LocalSecretsFile): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = resolve(dir, `.local-keys.${randomUUID()}.tmp`);
  writeFileSync(tempPath, JSON.stringify(data, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tempPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Windows ACLs govern file access outside POSIX chmod.
  }
}

export interface ProvisionResult {
  secretsPath: string;
  provisioned: string[];
  keptExisting: string[];
  rotated: string[];
}

/**
 * Idempotent team and local API key provisioning.
 * - Re-running without --rotate never mints extra active keys for teams that already have one.
 * - --rotate <slug> validates slug before mutation, revokes ONLY that team's default local key
 *   inside a DB transaction, preserves all other teams' stored keys, and replaces the secrets file atomically.
 * - Never silently rotates when an active key exists in DB but is missing from the local file.
 */
export async function runProvisioning(options: {
  client: Pick<PoolClient, "query">;
  pepper: string;
  allowedModels: readonly AllowedModelEntry[];
  secretsPath: string;
  rotateSlug?: string;
}): Promise<ProvisionResult> {
  const primary = options.allowedModels[0];
  if (!primary) {
    throw new Error("At least one allowed model must be configured.");
  }

  const existingSecrets = readExistingSecrets(options.secretsPath);
  const nextKeys: LocalSecretsFile["keys"] = {
    ...(existingSecrets?.keys ?? {}),
  };

  const provisioned: string[] = [];
  const keptExisting: string[] = [];
  const rotated: string[] = [];

  await options.client.query("BEGIN");
  try {
    for (const team of DEFAULT_TEAMS) {
      const teamRes = await options.client.query<{ id: string }>(
        `INSERT INTO teams (id, slug, name, environment)
         VALUES ($1, $2, $3, 'local')
         ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [randomUUID(), team.slug, team.name],
      );
      const teamId = teamRes.rows[0]?.id;
      if (!teamId) {
        throw new Error(`Failed to upsert team ${team.slug}`);
      }

      // Always keep the team's default route snapshot up to date (idempotent upsert).
      await options.client.query(
        `INSERT INTO route_snapshots (
           id, team_id, route_key, version, default_provider, default_model, allowed_models, is_active
         ) VALUES ($1, $2, 'default', 1, $3::text, $4, $5::jsonb, true)
         ON CONFLICT (team_id, route_key, version) DO UPDATE
         SET default_provider = EXCLUDED.default_provider,
             default_model = EXCLUDED.default_model,
             allowed_models = EXCLUDED.allowed_models`,
        [
          randomUUID(),
          teamId,
          primary.provider satisfies ProviderId,
          primary.model,
          JSON.stringify(options.allowedModels),
        ],
      );

      const isRotatingThis = options.rotateSlug === team.slug;
      const activeKeyRes = await options.client.query<{
        id: string;
        key_prefix: string;
      }>(
        `SELECT id, key_prefix FROM api_keys
         WHERE team_id = $1 AND label = 'Default local key' AND revoked_at IS NULL
         LIMIT 1`,
        [teamId],
      );
      const existingActive = activeKeyRes.rows[0];

      if (isRotatingThis) {
        if (existingActive) {
          await options.client.query(
            `UPDATE api_keys SET revoked_at = now()
             WHERE id = $1 AND revoked_at IS NULL`,
            [existingActive.id],
          );
        }
        const generated = generateApiKey(team.slug, options.pepper);
        await options.client.query(
          `INSERT INTO api_keys (id, team_id, key_prefix, key_digest, label)
           VALUES ($1, $2, $3, $4, 'Default local key')`,
          [randomUUID(), teamId, generated.keyPrefix, generated.keyDigest],
        );
        nextKeys[team.slug] = {
          teamId,
          keyPrefix: generated.keyPrefix,
          apiKey: generated.rawKey,
        };
        rotated.push(team.slug);
        continue;
      }

      if (existingActive) {
        if (!nextKeys[team.slug]) {
          throw new Error(
            `Team "${team.slug}" already has an active local key (${existingActive.key_prefix}) in PostgreSQL, but it is missing from ${options.secretsPath}. Run with --rotate ${team.slug} to rotate explicitly.`,
          );
        }
        keptExisting.push(team.slug);
        continue;
      }

      // No active local key yet — mint one.
      const generated = generateApiKey(team.slug, options.pepper);
      await options.client.query(
        `INSERT INTO api_keys (id, team_id, key_prefix, key_digest, label)
         VALUES ($1, $2, $3, $4, 'Default local key')`,
        [randomUUID(), teamId, generated.keyPrefix, generated.keyDigest],
      );
      nextKeys[team.slug] = {
        teamId,
        keyPrefix: generated.keyPrefix,
        apiKey: generated.rawKey,
      };
      provisioned.push(team.slug);
    }

    await options.client.query("COMMIT");
  } catch (err) {
    await options.client.query("ROLLBACK");
    throw err;
  }

  writeSecretsAtomic(options.secretsPath, {
    warning:
      "Local development secrets only. Never commit, log or expose to browser bundles.",
    generatedAt: new Date().toISOString(),
    keys: nextKeys,
  });

  return {
    secretsPath: options.secretsPath,
    provisioned,
    keptExisting,
    rotated,
  };
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  loadRootEnv({
    startDir: here,
    allowKeys: ["DATABASE_URL", "VEYRA_KEY_PEPPER", "OPENAI_MODEL", "GROQ_MODEL"],
  });

  // Validate CLI arguments before connecting or mutating anything.
  const args = parseProvisionArgs(process.argv.slice(2));

  const databaseUrl = process.env.DATABASE_URL;
  const pepper = process.env.VEYRA_KEY_PEPPER;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required.");
  }
  if (!pepper || pepper.length < 16) {
    throw new Error("VEYRA_KEY_PEPPER (min 16 chars) is required.");
  }

  const allowedModels: AllowedModelEntry[] = [];
  const openAiModel = process.env.OPENAI_MODEL?.trim();
  const groqModel = process.env.GROQ_MODEL?.trim();
  if (openAiModel) {
    allowedModels.push({ provider: "openai", model: openAiModel });
  }
  if (groqModel) {
    allowedModels.push({ provider: "groq", model: groqModel });
  }
  if (allowedModels.length === 0) {
    throw new Error(
      "Set at least one of OPENAI_MODEL or GROQ_MODEL before provisioning route snapshots.",
    );
  }

  const secretsPath = getSecretsFilePath(here);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const client = await pool.connect();
    try {
      const result = await runProvisioning({
        client,
        pepper,
        allowedModels,
        secretsPath,
        ...(args.rotateSlug ? { rotateSlug: args.rotateSlug } : {}),
      });
      console.log(
        `Provisioning complete: provisioned=[${result.provisioned.join(",")}] kept=[${result.keptExisting.join(",")}] rotated=[${result.rotated.join(",")}] secrets=${result.secretsPath}`,
      );
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

// Run CLI only when executed directly (allows unit testing exported helpers).
const executedDirectly =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (executedDirectly) {
  void main();
}
