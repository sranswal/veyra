import type { ProviderId } from "@veyra/contracts";
import {
  extractUsageFromObject,
  normalizeUpstreamError,
  type AdapterCallResult,
  type ChatCompletionRequest,
  type ProviderAdapter,
  type ProviderAdapterConfig,
} from "./types.js";

export function createOpenAiCompatibleAdapter(
  provider: ProviderId,
  config: ProviderAdapterConfig,
): ProviderAdapter {
  const normalizedBaseUrl = config.baseUrl.replace(/\/+$/, "");
  const fetchImpl = config.fetchImpl ?? fetch;

  return {
    provider,
    async chatCompletions(
      request: ChatCompletionRequest,
      options: { signal: AbortSignal; requestId: string },
    ): Promise<AdapterCallResult> {
      const startedAtMs = performance.now();
      const wantsStream = request.stream === true;

      const outboundPayload: Record<string, unknown> = {
        ...request,
        ...(wantsStream
          ? {
              stream: true,
              stream_options: {
                ...(request.stream_options ?? {}),
                include_usage: true,
              },
            }
          : {}),
      };

      let response: Response;
      try {
        response = await fetchImpl(`${normalizedBaseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.apiKey}`,
            "x-request-id": options.requestId,
          },
          body: JSON.stringify(outboundPayload),
          signal: options.signal,
        });
      } catch (err) {
        const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
        const isTimeout =
          err instanceof DOMException
            ? err.name === "TimeoutError" || err.name === "AbortError"
            : err instanceof Error && err.name === "AbortError";
        return {
          ok: false,
          provider,
          model: request.model,
          durationMs,
          error: isTimeout
            ? {
                statusCode: 504,
                errorCode: "provider_timeout_or_aborted",
                message: `Request to ${provider} timed out or was cancelled.`,
                outcome: "timeout",
                uncertainAfterDispatch: true,
              }
            : {
                statusCode: 502,
                errorCode: "provider_network_error",
                message: `Could not reach upstream provider (${provider}).`,
                outcome: "transient_error",
                uncertainAfterDispatch: true,
              },
        };
      }

      if (!response.ok) {
        const retryAfterHeader = response.headers.get("retry-after");
        let retryAfterMs: number | null = null;
        if (retryAfterHeader) {
          const trimmed = retryAfterHeader.trim();
          if (/^\d+$/.test(trimmed)) {
            retryAfterMs = Math.max(0, Number(trimmed) * 1000);
          } else {
            const parsedDate = Date.parse(trimmed);
            if (!Number.isNaN(parsedDate)) {
              retryAfterMs = Math.max(0, parsedDate - Date.now());
            }
          }
        }
        // Consume/discard upstream body without logging or reflecting it.
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancellation errors on non-OK bodies.
        }
        const normalized = normalizeUpstreamError(response.status, provider);
        normalized.uncertainAfterDispatch = false;
        if (retryAfterMs !== null) {
          normalized.retryAfterMs = retryAfterMs;
        }
        return {
          ok: false,
          provider,
          model: request.model,
          durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
          error: normalized,
        };
      }

      if (wantsStream) {
        if (!response.body) {
          return {
            ok: false,
            provider,
            model: request.model,
            durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
            error: {
              statusCode: 502,
              errorCode: "provider_empty_stream",
              message: `Upstream provider (${provider}) returned an empty stream.`,
              outcome: "transient_error",
              uncertainAfterDispatch: true,
            },
          };
        }
        return {
          ok: true,
          mode: "stream",
          provider,
          model: request.model,
          statusCode: response.status,
          responseStream: response.body,
          startedAtMs,
        };
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch {
        return {
          ok: false,
          provider,
          model: request.model,
          durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
          error: {
            statusCode: 502,
            errorCode: "provider_malformed_json",
            message: `Upstream provider (${provider}) returned invalid JSON.`,
            outcome: "transient_error",
            uncertainAfterDispatch: true,
          },
        };
      }

      if (
        typeof rawBody !== "object" ||
        rawBody === null ||
        Array.isArray(rawBody)
      ) {
        return {
          ok: false,
          provider,
          model: request.model,
          durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
          error: {
            statusCode: 502,
            errorCode: "provider_malformed_json",
            message: `Upstream provider (${provider}) returned an unexpected payload shape.`,
            outcome: "transient_error",
            uncertainAfterDispatch: true,
          },
        };
      }

      const body = rawBody as Record<string, unknown>;
      const directUsage = extractUsageFromObject(body.usage);
      const xGroqUsage =
        typeof body.x_groq === "object" && body.x_groq !== null
          ? extractUsageFromObject((body.x_groq as Record<string, unknown>).usage)
          : null;
      const usage = directUsage ??
        xGroqUsage ?? {
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
        };

      const choices: unknown[] = Array.isArray(body.choices) ? body.choices : [];
      const firstChoice: unknown = choices[0];
      const finishReason =
        typeof firstChoice === "object" &&
        firstChoice !== null &&
        typeof (firstChoice as Record<string, unknown>).finish_reason === "string"
          ? ((firstChoice as Record<string, unknown>).finish_reason as string)
          : null;

      return {
        ok: true,
        mode: "json",
        provider,
        model: request.model,
        statusCode: response.status,
        body,
        usage,
        finishReason,
        durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
      };
    },
  };
}

export function createOpenAiAdapter(
  config: Omit<ProviderAdapterConfig, "baseUrl"> & { baseUrl?: string },
): ProviderAdapter {
  return createOpenAiCompatibleAdapter("openai", {
    ...config,
    baseUrl: config.baseUrl ?? "https://api.openai.com/v1",
  });
}

export function createGroqAdapter(
  config: Omit<ProviderAdapterConfig, "baseUrl"> & { baseUrl?: string },
): ProviderAdapter {
  return createOpenAiCompatibleAdapter("groq", {
    ...config,
    baseUrl: config.baseUrl ?? "https://api.groq.com/openai/v1",
  });
}
