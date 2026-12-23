import {
  normalizeProviderId,
  type ActivityFilter,
  type ActivityStatusFilter,
  type ProviderId,
} from "@veyra/contracts";

const VALID_STATUS_FILTERS = new Set<ActivityStatusFilter>([
  "all",
  "failed_verification",
  "verified",
  "unverified",
  "fallback",
  "gateway_error",
]);

export function parseActivityFilter(
  searchParams: URLSearchParams,
): ActivityFilter {
  const rawStatus = searchParams.get("status");
  const status: ActivityStatusFilter =
    rawStatus !== null &&
    VALID_STATUS_FILTERS.has(rawStatus as ActivityStatusFilter)
      ? (rawStatus as ActivityStatusFilter)
      : "all";

  const rawProvider = searchParams.get("provider");
  const normalizedProvider = rawProvider
    ? normalizeProviderId(rawProvider)
    : null;
  const provider: "all" | ProviderId = normalizedProvider ?? "all";

  const fallbackOnly = searchParams.get("fallback") === "1";

  return { status, provider, fallbackOnly };
}

export function serializeActivityFilter(
  filter: ActivityFilter,
  current: URLSearchParams,
): URLSearchParams {
  const next = new URLSearchParams(current);

  if (filter.status === "all") {
    next.delete("status");
  } else {
    next.set("status", filter.status);
  }

  if (filter.provider === "all") {
    next.delete("provider");
  } else {
    next.set("provider", filter.provider);
  }

  if (filter.fallbackOnly) {
    next.set("fallback", "1");
  } else {
    next.delete("fallback");
  }

  return next;
}

export function parseDemoState(
  searchParams: URLSearchParams,
): "default" | "empty" | "loading" | "error" {
  const value = searchParams.get("demoState");
  if (value === "empty" || value === "loading" || value === "error") {
    return value;
  }
  return "default";
}

export function hasActiveFilter(filter: ActivityFilter): boolean {
  return (
    filter.status !== "all" || filter.provider !== "all" || filter.fallbackOnly
  );
}
