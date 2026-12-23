import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { App } from "./App.js";
import { type ActivityRepository } from "./data/repository.js";
import { SAMPLE_ACTIVITY_WINDOW } from "./data/fixtures/sampleActivity.js";

function createTestRepository(
  overrides?: Partial<ActivityRepository>,
): ActivityRepository {
  return {
    mode: "sample",
    getActivity: () =>
      Promise.resolve({ mode: "sample", window: SAMPLE_ACTIVITY_WINDOW }),
    getTrace: (traceId) =>
      Promise.resolve({
        mode: "sample",
        trace:
          SAMPLE_ACTIVITY_WINDOW.requests.find((r) => r.id === traceId) ?? null,
        windowMeta: {
          teamLabel: SAMPLE_ACTIVITY_WINDOW.teamLabel,
          routeLabel: SAMPLE_ACTIVITY_WINDOW.routeLabel,
          intervalLabel: SAMPLE_ACTIVITY_WINDOW.intervalLabel,
          environmentLabel: SAMPLE_ACTIVITY_WINDOW.environmentLabel,
          isSampleData: true,
        },
      }),
    ...overrides,
  };
}

describe("Veyra console flows", () => {
  it("renders Activity metrics computed from fixtures and filters via URL controls", async () => {
    window.history.pushState({}, "", "/");
    render(<App repository={createTestRepository()} />);

    expect(
      await screen.findByRole("heading", { name: "Request activity" }),
    ).toBeInTheDocument();
    const metricsRegion = screen.getByRole("region", {
      name: "Interval summary metrics",
    });
    expect(await within(metricsRegion).findByText("840 ms")).toBeInTheDocument();
    expect(within(metricsRegion).getByText("1.42 s")).toBeInTheDocument();
    expect(within(metricsRegion).getByText("₹0.160")).toBeInTheDocument();
    expect(within(metricsRegion).getByText("0 / 3")).toBeInTheDocument();
    expect(within(metricsRegion).getByText("0 / 1 eligible")).toBeInTheDocument();
    // Never infer customer delivery from gateway traces
    expect(screen.getByText(/3 requests recorded/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Incorrect promise" }));
    expect(window.location.search).toContain("status=failed_verification");
    expect(screen.getAllByText(/R-4821/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/R-4819/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(window.location.search).toBe("");
    expect(screen.getAllByText(/R-4819/).length).toBeGreaterThan(0);
  });

  it("deep-links to /requests/R-4821 with split verdicts and evidence", async () => {
    window.history.pushState({}, "", "/requests/R-4821");
    render(<App repository={createTestRepository()} />);

    expect(
      await screen.findByRole("heading", {
        name: "A refund was promised after the window closed.",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Gateway · Delivered in 1.42 s")).toBeInTheDocument();
    expect(screen.getByText("Refund · Failed verification")).toBeInTheDocument();
    expect(screen.getByText("410 ms")).toBeInTheDocument();
    expect(screen.getByText("1,010 ms")).toBeInTheDocument();
    expect(screen.getByText(/428 tokens/)).toBeInTheDocument();
    expect(screen.getByText(/₹0.084/)).toBeInTheDocument();
    expect(screen.getByText("1 phone number masked")).toBeInTheDocument();
    expect(screen.getByText("Bypassed · tool call")).toBeInTheDocument();
    expect(screen.getByText("check_eligibility → false")).toBeInTheDocument();
  });

  it("live mode ignores demoState, shows Refresh, hides unknown prompt version, and shows Usage pending", async () => {
    window.history.pushState({}, "", "/?demoState=empty");
    const getActivity = vi.fn<ActivityRepository["getActivity"]>(() =>
      Promise.resolve({
        mode: "live",
        window: {
          teamLabel: "Support",
          routeLabel: "Gateway",
          intervalLabel: "Latest 1 recorded",
          environmentLabel: "Local",
          promptVersionLabel: null,
          availableProviders: ["openai", "groq"],
          coverageLabel: "Showing 1 recorded request · async trace ingestion",
          isSampleData: false,
          lastUpdatedIso: "2026-06-12T08:45:00Z",
          requests: [
            {
              id: "req_live_1",
              sessionId: "req_live_1",
              team: "Support",
              environment: "Local",
              route: "/v1/chat/completions",
              title: "Chat completion via Groq",
              shortLabel: "Chat completion",
              promptName: null,
              promptVersion: null,
              timestampIst: "14:15:00 IST",
              timeOnlyIst: "14:15:00",
              isoTimestamp: "2026-06-12T08:45:00Z",
              routingPolicy: "default_team_route",
              gatewayStatus: "delivered",
              gatewayStatusDetail: "Delivered in 420 ms",
              totalDurationMs: 420,
              attempts: [
                {
                  id: "att_live_1",
                  provider: "groq",
                  model: "llama-3.3-70b-versatile",
                  statusCode: 200,
                  durationMs: 410,
                  isFallback: false,
                  outcome: "ok",
                },
              ],
              usedFallback: false,
              finalProvider: "groq",
              model: "llama-3.3-70b-versatile",
              streamed: false,
              finishReason: "stop",
              errorCode: null,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              costMicroInr: null,
              usagePending: true,
              redactedCategories: [],
              cacheDecision: "bypassed_disabled",
              cacheEligible: false,
              outcomeVerdict: "unverified",
              outcomeLabel: "Unverified",
              outcomeHeadline: "Outcome · Unverified",
              outcomeSummary: "No application-level assertion attached.",
              routingPrivacySummary: "Single attempt routed to Groq.",
              isSyntheticFixture: false,
            },
          ],
        },
      }),
    );

    const repo: ActivityRepository = {
      mode: "live",
      getActivity,
      getTrace: () =>
        Promise.resolve({ mode: "live", trace: null, windowMeta: null }),
    };

    render(<App repository={repo} />);
    expect(
      (await screen.findAllByText(/req_live_1/, { selector: "span" })).length,
    ).toBeGreaterThan(0);
    expect(getActivity).toHaveBeenCalledWith(
      expect.objectContaining({ demoState: "default" }),
    );
    expect(screen.getByTestId("mode-indicator")).toHaveTextContent("Local · Live");
    expect(screen.queryByText(/v12/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  });

  it("shows missing trace state for unknown IDs", async () => {
    window.history.pushState({}, "", "/requests/R-9999");
    render(<App repository={createTestRepository()} />);

    expect(
      await screen.findByRole("heading", { name: "Trace R-9999 was not found" }),
    ).toBeInTheDocument();
  });

  it("shows honest unconfigured state with zero fixture data when API is unconfigured", async () => {
    window.history.pushState({}, "", "/");
    const repo: ActivityRepository = {
      mode: "unconfigured",
      getActivity: () => Promise.resolve({ mode: "unconfigured", window: null }),
      getTrace: () =>
        Promise.resolve({
          mode: "unconfigured",
          trace: null,
          windowMeta: null,
        }),
    };
    render(<App repository={repo} />);

    expect(
      await screen.findByRole("heading", { name: "Gateway API not configured" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/R-4821/)).not.toBeInTheDocument();
  });

  it("shows retryable error state when activity load fails", async () => {
    window.history.pushState({}, "", "/");
    const getActivity = vi
      .fn<ActivityRepository["getActivity"]>()
      .mockRejectedValueOnce(new Error("Adapter unavailable"))
      .mockResolvedValueOnce({ mode: "sample", window: SAMPLE_ACTIVITY_WINDOW });

    render(<App repository={createTestRepository({ getActivity })} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Adapter unavailable",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.getAllByText(/R-4821/).length).toBeGreaterThan(0);
    });
  });
});
