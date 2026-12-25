import type { CacheDecision, ProviderId } from "./types.js";

export const MICRO_INR_PER_INR = 1_000_000;

export function providerDisplayName(provider: ProviderId): string {
  switch (provider) {
    case "openai":
      return "OpenAI";
    case "groq":
      return "Groq";
    case "gemini":
      return "Gemini";
  }
}

export function normalizeProviderId(value: string): ProviderId | null {
  switch (value.trim().toLowerCase()) {
    case "openai":
      return "openai";
    case "groq":
      return "groq";
    case "gemini":
      return "gemini";
    default:
      return null;
  }
}

/**
 * Formats durations per DESIGN.md:
 * milliseconds below 1 second, seconds at or above 1 second.
 */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const seconds = ms / 1000;
  return `${seconds.toFixed(2)} s`;
}

/**
 * Always formats a duration in explicit milliseconds (e.g. 410 ms, 1,010 ms)
 * for side-by-side provider attempt breakdowns.
 */
export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "—";
  }
  return `${Math.round(ms).toLocaleString("en-US")} ms`;
}

/**
 * Formats integer micro-INR values while retaining precision for small charges
 * such as ₹0.0007 (700 micro-INR) and printing standard 3-decimal totals like ₹0.160.
 */
export function formatInrFromMicro(
  microInr: number | null,
  options?: { minDecimals?: number; zeroAsDash?: boolean },
): string {
  if (microInr === null || !Number.isFinite(microInr)) {
    return "Usage pending";
  }
  if (microInr === 0 && options?.zeroAsDash) {
    return "—";
  }
  const minDecimals = options?.minDecimals ?? 3;
  const inr = microInr / MICRO_INR_PER_INR;

  const fixedSix = inr.toFixed(6);
  const trimmed = fixedSix.replace(/0+$/, "");
  const decimalPart = trimmed.split(".")[1] ?? "";
  const decimals = Math.max(minDecimals, Math.min(6, decimalPart.length));

  return `₹${inr.toFixed(decimals)}`;
}

export function formatCacheDecision(decision: CacheDecision): string {
  switch (decision) {
    case "hit":
      return "Cache hit";
    case "miss":
      return "Cache miss";
    case "bypassed_tool_call":
      return "Bypassed · tool call";
    case "bypassed_pii":
      return "Bypassed · PII";
    case "bypassed_disabled":
      return "Bypassed · disabled";
    case "bypassed_ineligible":
      return "Bypassed · ineligible";
    case "cache_unavailable":
      return "Cache unavailable";
  }
}

export function formatInteger(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  return Math.round(value).toLocaleString("en-US");
}

export function formatIstTime(isoTimestamp: string): {
  timeOnlyIst: string;
  timestampIst: string;
} {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    return { timeOnlyIst: "—", timestampIst: "—" };
  }
  const timeOnlyIst = date.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return {
    timeOnlyIst,
    timestampIst: `${timeOnlyIst} IST`,
  };
}
