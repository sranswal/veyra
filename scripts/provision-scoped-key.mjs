#!/usr/bin/env node
/**
 * Operator-only local CLI to issue, rotate, or revoke SCOPED internal service keys
 * (prompt_agent | eval_runner) persisted in api_keys.key_scopes.
 * NEVER prints raw keys to stdout/stderr — writes credentials ONLY to a restricted
 * ignored file specified via --out.
 *
 * Usage:
 *   DATABASE_URL=... VEYRA_KEY_PEPPER=... node scripts/provision-scoped-key.mjs issue \
 *     --team support --scope eval_runner --label runner-prod --out .secrets/eval.key
 *   ... revoke --key-id <id>
 *   ... rotate --team support --scope eval_runner --old-key-id <id> --label runner-v2 --out .secrets/eval-v2.key
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";

const requireFromDb = createRequire(
  new URL("../packages/db/package.json", import.meta.url),
);

function parseArgs(argv) {
  const cmd = argv[2];
  const flags = {};
  for (let i = 3; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k && k.startsWith("--") && v) flags[k.slice(2)] = v;
  }
  return { cmd, flags };
}

function makeDigest(rawKey, pepper) {
  return createHmac("sha256", pepper).update(rawKey).digest("hex");
}

function mintKey(scope) {
  const secret = `vk_svc_${scope === "eval_runner" ? "ev" : "ag"}_${randomBytes(24).toString("base64url")}`;
  const prefix = secret.slice(0, 14);
  const sha = createHash("sha256").update(secret).digest("hex").slice(0, 8);
  return { secret, prefix, fingerprint: sha };
}

function writeSecretRestricted(outPath, secret) {
  const abs = resolve(outPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${secret}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(abs, 0o600);
  } catch {
    // Windows NTFS ACLs govern file access separately.
  }
  return abs;
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  const databaseUrl = process.env.DATABASE_URL;
  const pepper = process.env.VEYRA_KEY_PEPPER;
  if (!databaseUrl || !pepper || pepper.length < 16) {
    console.error("DATABASE_URL and VEYRA_KEY_PEPPER (min 16 chars) are required.");
    process.exit(1);
  }
  const allowedScopes = new Set(["eval_runner", "prompt_agent"]);
  const { Pool } = requireFromDb("pg");
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    if (cmd === "revoke") {
      if (!flags["key-id"]) throw new Error("--key-id is required for revoke.");
      const res = await pool.query(
        "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
        [flags["key-id"]],
      );
      console.log(`Revoked scoped key id=${flags["key-id"]} (rows=${res.rowCount ?? 0}).`);
      return;
    }

    if (cmd !== "issue" && cmd !== "rotate") {
      throw new Error("Command must be one of: issue, rotate, revoke.");
    }
    const teamSlug = flags.team;
    const scope = flags.scope;
    const label = flags.label ?? `${scope}-key`;
    const outPath = flags.out;
    if (!teamSlug || !scope || !allowedScopes.has(scope) || !outPath) {
      throw new Error("--team, --scope (eval_runner|prompt_agent), and --out are required.");
    }

    const tRes = await pool.query("SELECT id FROM teams WHERE slug = $1 LIMIT 1", [teamSlug]);
    const teamId = tRes.rows[0]?.id;
    if (!teamId) throw new Error(`Team "${teamSlug}" not found.`);

    const minted = mintKey(scope);
    const keyId = `key_${randomUUID().slice(0, 12)}`;
    const digest = makeDigest(minted.secret, pepper);

    await pool.query("BEGIN");
    try {
      if (cmd === "rotate" && flags["old-key-id"]) {
        await pool.query(
          "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND team_id = $2",
          [flags["old-key-id"], teamId],
        );
      }
      await pool.query(
        `INSERT INTO api_keys (id, team_id, key_prefix, key_digest, label, key_scopes)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [keyId, teamId, minted.prefix, digest, label, JSON.stringify([scope])],
      );
      await pool.query("COMMIT");
    } catch (err) {
      await pool.query("ROLLBACK");
      throw err;
    }

    const savedAt = writeSecretRestricted(outPath, minted.secret);
    console.log(
      `Provisioned scoped key id=${keyId} team=${teamSlug} scope=${scope} fingerprint=${minted.fingerprint} savedTo=${savedAt} (secret redacted).`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Provisioning failed.");
  process.exit(1);
});
