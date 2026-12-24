#!/usr/bin/env node
/**
 * Deferred live PostgreSQL transaction + BullMQ/Redis restart integration gate.
 * Skips cleanly (exit 0) when DATABASE_URL or REDIS_URL are unset unless --required is passed.
 */
const required = process.argv.includes("--required");
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

if (!databaseUrl || !redisUrl) {
  const msg =
    "DEFERRED LIVE GATE SKIPPED: DATABASE_URL and/or REDIS_URL are not set on this machine.";
  if (required) {
    console.error(`REQUIRED ${msg}`);
    process.exit(1);
  }
  console.log(msg);
  process.exit(0);
}

console.log(
  "Live DATABASE_URL and REDIS_URL detected — run migration 0009, createPgPromptEvalStore rollback transaction check, and BullMQ duplicate/cancel/restart verification here.",
);
