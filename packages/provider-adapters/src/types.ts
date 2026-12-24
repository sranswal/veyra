import type { ProviderId } from "@veyra/contracts";

export interface NormalizedUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

export interface ChatCompletionRequest {
  model: string;
  messages: unknown[];
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream_options?: { include_usage?: boolean };
  [key: string]: unknown;
}

export interface NormalizedUpstreamError {
  statusCode: number;
  errorCode: string;
  message: string;
  outcome: "transient_error" | "timeout" | "client_error";
  retryAfterMs?: number | null;
  /** True when failure occurred after possible HTTP dispatch (timeout, network loss, unreadable 2xx body). */
  uncertainAfterDispatch?: boolean;
}

export type AdapterCallResult =
  | {
      ok: true;
      mode: "json";
      provider: ProviderId;
      model: string;
      statusCode: number;
      body: Record<string, unknown>;
      usage: NormalizedUsage;
      finishReason: string | null;
      durationMs: number;
    }
  | {
      ok: true;
      mode: "stream";
      provider: ProviderId;
      model: string;
      statusCode: number;
      responseStream: ReadableStream<Uint8Array>;
      startedAtMs: number;
    }
  | {
      ok: false;
      provider: ProviderId;
      model: string;
      error: NormalizedUpstreamError;
      durationMs: number;
    };

export interface ProviderAdapterConfig {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export interface ProviderAdapter {
  readonly provider: ProviderId;
  chatCompletions(
    request: ChatCompletionRequest,
    options: { signal: AbortSignal; requestId: string },
  ): Promise<AdapterCallResult>;
}

export function normalizeUpstreamError(
  statusCode: number,
  provider: ProviderId,
): NormalizedUpstreamError {
  if (statusCode === 401 || statusCode === 403) {
    return {
      statusCode: 502,
      errorCode: "provider_auth_error",
      message: `Upstream provider (${provider}) rejected gateway credentials.`,
      outcome: "transient_error",
    };
  }
  if (statusCode === 429) {
    return {
      statusCode: 429,
      errorCode: "provider_rate_limited",
      message: `Upstream provider (${provider}) rate-limited the request.`,
      outcome: "transient_error",
    };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return {
      statusCode: 400,
      errorCode: "provider_invalid_request",
      message: `Upstream provider (${provider}) rejected the request parameters.`,
      outcome: "client_error",
    };
  }
  return {
    statusCode: 502,
    errorCode: "provider_upstream_error",
    message: `Upstream provider (${provider}) failed with status ${statusCode}.`,
    outcome: "transient_error",
  };
}

export function extractUsageFromObject(
  value: unknown,
): NormalizedUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const prompt =
    typeof obj.prompt_tokens === "number" && Number.isFinite(obj.prompt_tokens)
      ? Math.max(0, Math.round(obj.prompt_tokens))
      : null;
  const completion =
    typeof obj.completion_tokens === "number" &&
    Number.isFinite(obj.completion_tokens)
      ? Math.max(0, Math.round(obj.completion_tokens))
      : null;
  const total =
    typeof obj.total_tokens === "number" && Number.isFinite(obj.total_tokens)
      ? Math.max(0, Math.round(obj.total_tokens))
      : prompt !== null && completion !== null
        ? prompt + completion
        : null;

  if (prompt === null && completion === null && total === null) {
    return null;
  }
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total,
  };
}
