import {
  parseActivityWindow,
  parseTraceRecord,
  type ActivityDataResult,
  type ActivityWindow,
  type DataSourceMode,
  type TraceLookupResult,
} from "@veyra/contracts";

export interface FetchOptions {
  /** Demo-only simulation flag; strictly ignored in live and unconfigured modes. */
  demoState?: "default" | "empty" | "loading" | "error";
  signal?: AbortSignal;
}

export interface ActivityRepository {
  readonly mode: DataSourceMode;
  getActivity(options?: FetchOptions): Promise<ActivityDataResult>;
  getTrace(traceId: string, options?: FetchOptions): Promise<TraceLookupResult>;
}

export function isDemoModeEnabled(): boolean {
  return __VEYRA_DEMO_MODE__ && __VEYRA_DATA_MODE__ === "sample";
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

function extractApiErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw === "object" && raw !== null && "error" in raw) {
    const inner = (raw as { error?: unknown }).error;
    if (
      typeof inner === "object" &&
      inner !== null &&
      "message" in inner &&
      typeof (inner as { message?: unknown }).message === "string"
    ) {
      return (inner as { message: string }).message;
    }
  }
  return fallback;
}

export function createLiveActivityRepository(): ActivityRepository {
  return {
    mode: "live",
    async getActivity(options) {
      const response = await fetch("/api/activity?limit=50", {
        method: "GET",
        headers: { accept: "application/json" },
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok) {
        let message = `Control plane returned HTTP ${response.status}.`;
        try {
          const json: unknown = await response.json();
          message = extractApiErrorMessage(json, message);
        } catch {
          // Keep status-based message when body is not JSON.
        }
        throw new Error(message);
      }

      const payload: unknown = await response.json();
      const windowData = parseActivityWindow(payload);
      if (!windowData) {
        throw new Error(
          "Control plane returned an invalid activity payload shape.",
        );
      }
      return {
        mode: "live",
        window: windowData,
      };
    },
    async getTrace(traceId, options) {
      const response = await fetch(
        `/api/requests/${encodeURIComponent(traceId)}`,
        {
          method: "GET",
          headers: { accept: "application/json" },
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
      if (response.status === 404) {
        return {
          mode: "live",
          trace: null,
          windowMeta: null,
        };
      }
      if (!response.ok) {
        let message = `Control plane returned HTTP ${response.status}.`;
        try {
          const json: unknown = await response.json();
          message = extractApiErrorMessage(json, message);
        } catch {
          // Keep status-based message when body is not JSON.
        }
        throw new Error(message);
      }

      const payload: unknown = await response.json();
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("trace" in payload)
      ) {
        throw new Error(
          "Control plane returned an invalid trace payload shape.",
        );
      }

      const rawTrace = payload.trace;
      const trace = parseTraceRecord(rawTrace);
      if (!trace) {
        throw new Error(
          "Control plane returned a trace that failed contract validation.",
        );
      }

      const rawMeta = (payload as { windowMeta?: unknown }).windowMeta;
      const windowMeta =
        typeof rawMeta === "object" && rawMeta !== null
          ? ({
              teamLabel:
                "teamLabel" in rawMeta && typeof rawMeta.teamLabel === "string"
                  ? rawMeta.teamLabel
                  : trace.team,
              routeLabel:
                "routeLabel" in rawMeta && typeof rawMeta.routeLabel === "string"
                  ? rawMeta.routeLabel
                  : trace.route,
              intervalLabel:
                "intervalLabel" in rawMeta &&
                typeof rawMeta.intervalLabel === "string"
                  ? rawMeta.intervalLabel
                  : "Latest recorded",
              environmentLabel:
                "environmentLabel" in rawMeta &&
                typeof rawMeta.environmentLabel === "string"
                  ? rawMeta.environmentLabel
                  : trace.environment,
              isSampleData: false,
            } satisfies NonNullable<TraceLookupResult["windowMeta"]>)
          : null;

      return {
        mode: "live",
        trace,
        windowMeta,
      };
    },
  };
}

export function createActivityRepository(): ActivityRepository {
  if (__VEYRA_DATA_MODE__ === "live") {
    return createLiveActivityRepository();
  }

  if (!isDemoModeEnabled()) {
    return {
      mode: "unconfigured",
      getActivity() {
        return Promise.resolve({
          mode: "unconfigured",
          window: null,
        });
      },
      getTrace() {
        return Promise.resolve({
          mode: "unconfigured",
          trace: null,
          windowMeta: null,
        });
      },
    };
  }

  return {
    mode: "sample",
    async getActivity(options) {
      if (options?.demoState === "loading") {
        await wait(60_000, options.signal);
      }
      if (options?.demoState === "error") {
        await wait(80, options.signal);
        throw new Error(
          "Could not load activity from the local sample adapter. Retry to reload the recorded interval.",
        );
      }

      const mod = (await import("./fixtures/sampleActivity.js")) as {
        SAMPLE_ACTIVITY_WINDOW: ActivityWindow | null;
      };
      const sampleWindow = mod.SAMPLE_ACTIVITY_WINDOW;

      if (!sampleWindow) {
        return { mode: "unconfigured", window: null };
      }

      if (options?.demoState === "empty") {
        return {
          mode: "sample",
          window: {
            ...sampleWindow,
            requests: [],
          },
        };
      }

      return {
        mode: "sample",
        window: sampleWindow,
      };
    },
    async getTrace(traceId, options) {
      if (options?.demoState === "loading") {
        await wait(60_000, options.signal);
      }
      if (options?.demoState === "error") {
        await wait(80, options.signal);
        throw new Error(
          "Trace read failed. The last known view is retained if available.",
        );
      }

      const mod = (await import("./fixtures/sampleActivity.js")) as {
        SAMPLE_ACTIVITY_WINDOW: ActivityWindow | null;
      };
      const sampleWindow = mod.SAMPLE_ACTIVITY_WINDOW;

      if (!sampleWindow) {
        return { mode: "unconfigured", trace: null, windowMeta: null };
      }

      const match =
        sampleWindow.requests.find((r) => r.id === traceId) ?? null;

      return {
        mode: "sample",
        trace: match,
        windowMeta: {
          teamLabel: sampleWindow.teamLabel,
          routeLabel: sampleWindow.routeLabel,
          intervalLabel: sampleWindow.intervalLabel,
          environmentLabel: sampleWindow.environmentLabel,
          isSampleData: sampleWindow.isSampleData,
        },
      };
    },
  };
}
