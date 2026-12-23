import type { ProviderId } from "@veyra/contracts";
import type { Redis } from "ioredis";
import type { Clock } from "./clock.js";

export type BreakerStateName = "closed" | "open" | "half_open";

export interface BreakerAcquireResult {
  allowed: boolean;
  state: BreakerStateName;
  epoch: number;
  probeLeaseToken: string | null;
}

export interface BreakerSnapshot {
  state: BreakerStateName;
  consecutiveFailures: number;
  openUntilMs: number;
  epoch: number;
}

export interface CircuitBreaker {
  acquire(key: string): Promise<BreakerAcquireResult>;
  recordSuccess(
    key: string,
    context: { epoch: number; probeLeaseToken: string | null },
  ): Promise<void>;
  recordTransientFailure(
    key: string,
    context: { epoch: number; probeLeaseToken: string | null },
  ): Promise<void>;
  snapshot(key: string): Promise<BreakerSnapshot>;
}

export interface BreakerConfig {
  failureThreshold?: number;
  openDurationMs?: number;
  probeLeaseMs?: number;
}

export function buildBreakerKey(
  provider: ProviderId,
  model: string,
  credentialPool = "default",
): string {
  // Never include raw API keys or secrets in the breaker key.
  const safePool = credentialPool.replace(/[^a-z0-9_-]/gi, "_").slice(0, 32);
  const safeModel = model.replace(/[^a-z0-9._-]/gi, "_").slice(0, 64);
  return `veyra:cb:${provider}:${safeModel}:${safePool}`;
}

/**
 * Deterministic in-memory circuit breaker for tests and Docker-independent local sim.
 * - Opens after 5 consecutive transient failures for 30 s.
 * - Grants exactly ONE leased half-open probe when cooldown expires.
 * - Ignores stale completions from an older epoch or mismatched lease token.
 */
export function createMemoryCircuitBreaker(
  clock: Clock,
  config?: BreakerConfig,
): CircuitBreaker {
  const failureThreshold = config?.failureThreshold ?? 5;
  const openDurationMs = config?.openDurationMs ?? 30_000;
  const probeLeaseMs = config?.probeLeaseMs ?? 15_000;

  interface Entry {
    state: BreakerStateName;
    consecutiveFailures: number;
    openUntilMs: number;
    probeLeaseToken: string | null;
    probeLeaseUntilMs: number;
    epoch: number;
  }

  const entries = new Map<string, Entry>();
  let seq = 0;

  const getOrInit = (key: string): Entry => {
    let e = entries.get(key);
    if (!e) {
      e = {
        state: "closed",
        consecutiveFailures: 0,
        openUntilMs: 0,
        probeLeaseToken: null,
        probeLeaseUntilMs: 0,
        epoch: 1,
      };
      entries.set(key, e);
    }
    return e;
  };

  return {
    acquire(key) {
      const now = clock.now();
      const e = getOrInit(key);

      if (e.state === "closed") {
        return Promise.resolve({
          allowed: true,
          state: "closed",
          epoch: e.epoch,
          probeLeaseToken: null,
        });
      }

      if (e.state === "open") {
        if (now >= e.openUntilMs) {
          seq += 1;
          const token = `probe_${seq}_${now}`;
          e.state = "half_open";
          e.probeLeaseToken = token;
          e.probeLeaseUntilMs = now + probeLeaseMs;
          e.epoch += 1;
          return Promise.resolve({
            allowed: true,
            state: "half_open",
            epoch: e.epoch,
            probeLeaseToken: token,
          });
        }
        return Promise.resolve({
          allowed: false,
          state: "open",
          epoch: e.epoch,
          probeLeaseToken: null,
        });
      }

      // Half-open: allow new probe only if previous lease expired.
      if (now >= e.probeLeaseUntilMs) {
        seq += 1;
        const token = `probe_${seq}_${now}`;
        e.probeLeaseToken = token;
        e.probeLeaseUntilMs = now + probeLeaseMs;
        e.epoch += 1;
        return Promise.resolve({
          allowed: true,
          state: "half_open",
          epoch: e.epoch,
          probeLeaseToken: token,
        });
      }

      return Promise.resolve({
        allowed: false,
        state: "half_open",
        epoch: e.epoch,
        probeLeaseToken: null,
      });
    },

    recordSuccess(key, context) {
      const e = getOrInit(key);
      // Ignore stale completions from previous epochs or superseded probes.
      if (context.epoch !== e.epoch) {
        return Promise.resolve();
      }
      if (e.state === "half_open") {
        if (context.probeLeaseToken !== e.probeLeaseToken) {
          return Promise.resolve();
        }
        e.state = "closed";
        e.consecutiveFailures = 0;
        e.openUntilMs = 0;
        e.probeLeaseToken = null;
        e.probeLeaseUntilMs = 0;
        e.epoch += 1;
        return Promise.resolve();
      }
      e.consecutiveFailures = 0;
      return Promise.resolve();
    },

    recordTransientFailure(key, context) {
      const now = clock.now();
      const e = getOrInit(key);
      if (context.epoch !== e.epoch) {
        return Promise.resolve();
      }
      if (e.state === "half_open") {
        if (context.probeLeaseToken !== e.probeLeaseToken) {
          return Promise.resolve();
        }
        e.state = "open";
        e.openUntilMs = now + openDurationMs;
        e.probeLeaseToken = null;
        e.probeLeaseUntilMs = 0;
        e.epoch += 1;
        return Promise.resolve();
      }
      if (e.state === "closed") {
        e.consecutiveFailures += 1;
        if (e.consecutiveFailures >= failureThreshold) {
          e.state = "open";
          e.openUntilMs = now + openDurationMs;
          e.epoch += 1;
        }
      }
      return Promise.resolve();
    },

    snapshot(key) {
      const e = getOrInit(key);
      return Promise.resolve({
        state: e.state,
        consecutiveFailures: e.consecutiveFailures,
        openUntilMs: e.openUntilMs,
        epoch: e.epoch,
      });
    },
  };
}

// Atomic Redis Lua scripts for multi-process breaker coordination (deferred verification until Docker).
const ACQUIRE_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local probeLeaseMs = tonumber(ARGV[2])
local token = ARGV[3]

local state = redis.call('HGET', key, 'state') or 'closed'
local epoch = tonumber(redis.call('HGET', key, 'epoch') or '1')
local openUntil = tonumber(redis.call('HGET', key, 'openUntil') or '0')
local leaseUntil = tonumber(redis.call('HGET', key, 'leaseUntil') or '0')

if state == 'closed' then
  return {1, 'closed', epoch, ''}
end
if state == 'open' and now >= openUntil then
  epoch = epoch + 1
  redis.call('HSET', key, 'state', 'half_open', 'epoch', epoch, 'leaseToken', token, 'leaseUntil', now + probeLeaseMs)
  return {1, 'half_open', epoch, token}
end
if state == 'half_open' and now >= leaseUntil then
  epoch = epoch + 1
  redis.call('HSET', key, 'state', 'half_open', 'epoch', epoch, 'leaseToken', token, 'leaseUntil', now + probeLeaseMs)
  return {1, 'half_open', epoch, token}
end
return {0, state, epoch, ''}
`;

const SUCCESS_LUA = `
local key = KEYS[1]
local expectedEpoch = tonumber(ARGV[1])
local token = ARGV[2]

local state = redis.call('HGET', key, 'state') or 'closed'
local epoch = tonumber(redis.call('HGET', key, 'epoch') or '1')
if epoch ~= expectedEpoch then
  return 0
end
if state == 'half_open' then
  local activeToken = redis.call('HGET', key, 'leaseToken') or ''
  if activeToken ~= token then
    return 0
  end
  redis.call('HSET', key, 'state', 'closed', 'failures', 0, 'openUntil', 0, 'leaseToken', '', 'leaseUntil', 0, 'epoch', epoch + 1)
  return 1
end
redis.call('HSET', key, 'failures', 0)
return 1
`;

const FAILURE_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local expectedEpoch = tonumber(ARGV[2])
local token = ARGV[3]
local threshold = tonumber(ARGV[4])
local openDurationMs = tonumber(ARGV[5])

local state = redis.call('HGET', key, 'state') or 'closed'
local epoch = tonumber(redis.call('HGET', key, 'epoch') or '1')
if epoch ~= expectedEpoch then
  return 0
end
if state == 'half_open' then
  local activeToken = redis.call('HGET', key, 'leaseToken') or ''
  if activeToken ~= token then
    return 0
  end
  redis.call('HSET', key, 'state', 'open', 'openUntil', now + openDurationMs, 'leaseToken', '', 'leaseUntil', 0, 'epoch', epoch + 1)
  return 1
end
if state == 'closed' then
  local failures = tonumber(redis.call('HINCRBY', key, 'failures', 1))
  if failures >= threshold then
    redis.call('HSET', key, 'state', 'open', 'openUntil', now + openDurationMs, 'epoch', epoch + 1)
  end
  return 1
end
return 0
`;

export function createRedisCircuitBreaker(
  redis: Redis,
  clock: Clock,
  config?: BreakerConfig,
): CircuitBreaker {
  const failureThreshold = config?.failureThreshold ?? 5;
  const openDurationMs = config?.openDurationMs ?? 30_000;
  const probeLeaseMs = config?.probeLeaseMs ?? 15_000;

  return {
    async acquire(key) {
      const now = clock.now();
      const token = `probe_${now}_${Math.floor(clock.random() * 1_000_000)}`;
      const res = (await redis.eval(
        ACQUIRE_LUA,
        1,
        key,
        String(now),
        String(probeLeaseMs),
        token,
      )) as [number, BreakerStateName, number, string];
      return {
        allowed: res[0] === 1,
        state: res[1],
        epoch: res[2],
        probeLeaseToken: res[3] ? res[3] : null,
      };
    },
    async recordSuccess(key, context) {
      await redis.eval(
        SUCCESS_LUA,
        1,
        key,
        String(context.epoch),
        context.probeLeaseToken ?? "",
      );
    },
    async recordTransientFailure(key, context) {
      await redis.eval(
        FAILURE_LUA,
        1,
        key,
        String(clock.now()),
        String(context.epoch),
        context.probeLeaseToken ?? "",
        String(failureThreshold),
        String(openDurationMs),
      );
    },
    async snapshot(key) {
      const raw = await redis.hgetall(key);
      return {
        state: (raw.state as BreakerStateName | undefined) ?? "closed",
        consecutiveFailures: Number(raw.failures ?? 0),
        openUntilMs: Number(raw.openUntil ?? 0),
        epoch: Number(raw.epoch ?? 1),
      };
    },
  };
}
