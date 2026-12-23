import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface GeneratedApiKey {
  rawKey: string;
  keyPrefix: string;
  keyDigest: string;
}

/**
 * Generates a high-entropy scoped API key and computes its keyed HMAC-SHA256 digest.
 * Never store or log `rawKey` in PostgreSQL, stdout logs or frontend bundles.
 */
export function generateApiKey(
  teamSlug: string,
  pepper: string,
): GeneratedApiKey {
  const safeSlug = teamSlug.replace(/[^a-z0-9-]/gi, "").toLowerCase().slice(0, 12);
  const entropy = randomBytes(24).toString("base64url");
  const rawKey = `vy_${safeSlug}_${entropy}`;
  const keyPrefix = rawKey.slice(0, Math.min(rawKey.length, 10 + safeSlug.length));
  const keyDigest = computeKeyDigest(rawKey, pepper);
  return { rawKey, keyPrefix, keyDigest };
}

export function computeKeyDigest(rawKey: string, pepper: string): string {
  if (!pepper || pepper.length < 16) {
    throw new Error("VEYRA_KEY_PEPPER must be at least 16 characters.");
  }
  return createHmac("sha256", pepper).update(rawKey, "utf8").digest("hex");
}

export function verifyKeyDigest(
  rawKey: string,
  expectedHexDigest: string,
  pepper: string,
): boolean {
  const computed = Buffer.from(computeKeyDigest(rawKey, pepper), "hex");
  const expected = Buffer.from(expectedHexDigest, "hex");
  if (computed.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(computed, expected);
}
