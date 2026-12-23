import type { Redis } from "ioredis";
import type { Clock } from "./clock.js";

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtIso: string;
}

export interface RateLimiter {
  admit(
    keyId: string,
    limitPerMinute: number,
    requestId: string,
  ): Promise<RateLimitResult>;
}

const WINDOW_MS = 60_000;

/**
 * Deterministic in-memory rolling 60-second per-key RPM limiter.
 */
export function createMemoryRateLimiter(clock: Clock): RateLimiter {
  const buckets = new Map<string, Array<{ id: string; ts: number }>>();

  return {
    admit(keyId, limitPerMinute, requestId) {
      const now = clock.now();
      const cutoff = now - WINDOW_MS;
      const entries = (buckets.get(keyId) ?? []).filter((e) => e.ts > cutoff);

      if (entries.length >= limitPerMinute) {
        const oldest = entries[0];
        const resetMs = oldest ? oldest.ts + WINDOW_MS : now + WINDOW_MS;
        const retryAfterMs = Math.max(1, resetMs - now);
        buckets.set(keyId, entries);
        return Promise.resolve({
          allowed: false,
          limit: limitPerMinute,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
          resetAtIso: new Date(resetMs).toISOString(),
        });
      }

      entries.push({ id: requestId, ts: now });
      buckets.set(keyId, entries);
      const oldest = entries[0];
      const resetMs = oldest ? oldest.ts + WINDOW_MS : now + WINDOW_MS;

      return Promise.resolve({
        allowed: true,
        limit: limitPerMinute,
        remaining: Math.max(0, limitPerMinute - entries.length),
        retryAfterSeconds: 0,
        resetAtIso: new Date(resetMs).toISOString(),
      });
    },
  };
}

// Atomic Redis rolling 60s window using server TIME (no client clock skew).
const RPM_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local requestId = ARGV[3]

local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cutoff = nowMs - windowMs

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)

if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestTs = nowMs
  if #oldest >= 2 then
    oldestTs = tonumber(oldest[2])
  end
  local resetMs = oldestTs + windowMs
  local retryMs = resetMs - nowMs
  if retryMs < 1 then retryMs = 1 end
  return {0, 0, retryMs, resetMs}
end

redis.call('ZADD', key, nowMs, requestId)
redis.call('PEXPIRE', key, windowMs + 1000)
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldestTs = nowMs
if #oldest >= 2 then
  oldestTs = tonumber(oldest[2])
end
local resetMs = oldestTs + windowMs
return {1, limit - (count + 1), 0, resetMs}
`;

export function createRedisRateLimiter(redis: Redis): RateLimiter {
  return {
    async admit(keyId, limitPerMinute, requestId) {
      const redisKey = `veyra:rpm:${keyId}`;
      const res = (await redis.eval(
        RPM_LUA,
        1,
        redisKey,
        String(limitPerMinute),
        String(WINDOW_MS),
        requestId,
      )) as [number, number, number, number];

      const allowed = res[0] === 1;
      const remaining = Math.max(0, res[1]);
      const retryMs = Math.max(0, res[2]);
      const resetMs = res[3];
      return {
        allowed,
        limit: limitPerMinute,
        remaining,
        retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(retryMs / 1000)),
        resetAtIso: new Date(resetMs).toISOString(),
      };
    },
  };
}
