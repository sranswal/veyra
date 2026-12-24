import { useEffect, useMemo, useRef } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import {
  computeActivityMetrics,
  filterActivityRequests,
  formatCacheDecision,
  formatDuration,
  formatInrFromMicro,
  formatInteger,
  providerDisplayName,
  type ActivityOutcomeFilter,
  type ActivityStatusFilter,
  type ProviderId,
  type TraceRecord,
  type WorkspaceSession,
} from "@veyra/contracts";
import { StatusMark, VeyraButton, type StatusTone } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import {
  hasActiveFilter,
  parseActivityFilter,
  parseDemoState,
  serializeActivityFilter,
} from "../lib/filters.js";
import styles from "./ActivityPage.module.css";

interface ActivityPageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

interface ActivityLocationState {
  restoreTraceId?: string;
}

const STATUS_OPTIONS: ReadonlyArray<{
  value: ActivityStatusFilter;
  label: string;
}> = [
  { value: "all", label: "All" },
  { value: "failed_verification", label: "Incorrect promise" },
  { value: "verified", label: "Receipt verified" },
  { value: "unverified", label: "Unverified" },
  { value: "fallback", label: "Fallback" },
  { value: "gateway_error", label: "Gateway error" },
];

function formatCostCell(row: TraceRecord): string {
  if (row.costStatus === "unpriced") return "Unpriced";
  if (row.costStatus === "pending") return "Usage pending";
  if (row.costStatus === "confirmed_zero") return "₹0.000";
  return formatInrFromMicro(row.costMicroInr);
}

function verdictTone(row: TraceRecord): StatusTone {
  switch (row.outcomeVerdict) {
    case "failed_verification":
      return "failure";
    case "verified":
      return "success";
    case "unverified":
      return "unverified";
  }
}

export function ActivityPage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: ActivityPageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const locationState = location.state as ActivityLocationState | null;
  const restoredForRef = useRef<string | null>(null);

  const filter = useMemo(
    () => parseActivityFilter(searchParams),
    [searchParams],
  );
  // Strictly ignore demoState in live and unconfigured modes.
  const demoState =
    repository.mode === "sample" ? parseDemoState(searchParams) : "default";
  const teamParam = searchParams.get("team");
  const fromParam = searchParams.get("from");
  const toParam = searchParams.get("to");
  const cursorParam = searchParams.get("cursor");
  const outcomeParam =
    (searchParams.get("outcome") as ActivityOutcomeFilter | null) ?? "all";
  const routeKeyParam = searchParams.get("routeKey");
  const returnTo = searchParams.get("returnTo");

  const query = useQuery({
    queryKey: [
      "activity",
      repository.mode,
      demoState,
      session?.userId ?? "anon",
      teamParam ?? "default",
      fromParam ?? "",
      toParam ?? "",
      cursorParam ?? "",
      outcomeParam,
      routeKeyParam ?? "all",
    ],
    queryFn: ({ signal }) =>
      repository.getActivity({
        demoState,
        signal,
        ...(teamParam ? { team: teamParam } : {}),
        ...(fromParam ? { from: fromParam } : {}),
        ...(toParam ? { to: toParam } : {}),
        ...(cursorParam ? { cursor: cursorParam } : {}),
        ...(outcomeParam !== "all" ? { outcome: outcomeParam } : {}),
        ...(routeKeyParam && routeKeyParam !== "all" ? { routeKey: routeKeyParam } : {}),
      }),
    placeholderData: (previousData) => previousData,
    retry: false,
  });

  const windowData = query.data?.window ?? null;
  const allRequests = useMemo(
    () => windowData?.requests ?? [],
    [windowData],
  );

  const metrics = useMemo(
    () => computeActivityMetrics(allRequests),
    [allRequests],
  );

  const filteredRequests = useMemo(
    () => filterActivityRequests(allRequests, filter),
    [allRequests, filter],
  );

  const availableProviders = useMemo<readonly ProviderId[]>(() => {
    if (windowData && windowData.availableProviders.length > 0) {
      return windowData.availableProviders;
    }
    const derived = new Set<ProviderId>();
    for (const r of allRequests) {
      if (r.finalProvider) derived.add(r.finalProvider);
    }
    return Array.from(derived);
  }, [windowData, allRequests]);

  const currentSearch = searchParams.toString();
  const backSearch = currentSearch ? `?${currentSearch}` : "";

  useEffect(() => {
    document.title = "Veyra · Activity";
  }, []);

  // Restore focus to the row link when navigating back from a trace.
  useEffect(() => {
    const traceId = locationState?.restoreTraceId;
    if (!traceId || query.isPending || restoredForRef.current === traceId) {
      return;
    }
    const target = document.querySelector<HTMLAnchorElement>(
      `a[data-trace-link="${traceId}"]`,
    );
    if (target) {
      target.focus();
      restoredForRef.current = traceId;
    }
  }, [locationState?.restoreTraceId, query.isPending, filteredRequests]);

  const updateFilter = (next: Partial<typeof filter>) => {
    const merged = { ...filter, ...next };
    setSearchParams(serializeActivityFilter(merged, searchParams), {
      replace: false,
    });
  };

  const clearFilters = () => {
    setSearchParams(
      serializeActivityFilter(
        { status: "all", provider: "all", fallbackOnly: false },
        searchParams,
      ),
      { replace: false },
    );
  };

  const columns = useMemo<ColumnDef<TraceRecord>[]>(
    () => [
      {
        id: "time",
        header: "Time (IST)",
        cell: ({ row }) => (
          <span className={styles.timeCell}>{row.original.timeOnlyIst}</span>
        ),
      },
      {
        id: "request",
        header: "Request",
        cell: ({ row }) => (
          <div className={styles.requestCell}>
            <Link
              to={`/requests/${encodeURIComponent(row.original.id)}`}
              state={{ backSearch }}
              data-trace-link={row.original.id}
              className={styles.requestLink}
            >
              <span className={styles.requestLinkTitle}>
                {row.original.shortLabel}
              </span>
              <span className={styles.requestDot} aria-hidden="true">
                ·
              </span>
              <span className={styles.requestId}>{row.original.id}</span>
            </Link>
            {teamParam === "all" && row.original.team ? (
              <span className={styles.fallbackTag}> · {row.original.team}</span>
            ) : null}
          </div>
        ),
      },
      {
        id: "provider",
        header: "Provider",
        cell: ({ row }) => (
          <span className={styles.providerCell}>
            {row.original.finalProvider
              ? providerDisplayName(row.original.finalProvider)
              : "No attempt"}
            {row.original.usedFallback ? (
              <span className={styles.fallbackTag}> via fallback</span>
            ) : null}
            {row.original.policyDecision === "blocked_topic" ? (
              <span className={styles.fallbackTag}> · policy blocked</span>
            ) : row.original.schemaValidationStatus === "invalid_repaired" ? (
              <span className={styles.fallbackTag}> · repaired</span>
            ) : row.original.schemaValidationStatus === "invalid_failed" ? (
              <span className={styles.fallbackTag}> · schema failed</span>
            ) : null}
          </span>
        ),
      },
      {
        id: "duration",
        header: "Duration",
        meta: { numeric: true },
        cell: ({ row }) => formatDuration(row.original.totalDurationMs),
      },
      {
        id: "cost",
        header: "Cost",
        meta: { numeric: true },
        cell: ({ row }) => formatCostCell(row.original),
      },
      {
        id: "outcome",
        header: "Outcome",
        meta: { numeric: true },
        cell: ({ row }) => (
          <StatusMark
            tone={verdictTone(row.original)}
            label={row.original.outcomeLabel}
          />
        ),
      },
    ],
    [backSearch, teamParam],
  );

  const table = useReactTable({
    data: filteredRequests,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const needsReviewCount = allRequests.filter(
    (r) => r.outcomeVerdict === "failed_verification",
  ).length;

  const modeBadge =
    repository.mode === "sample"
      ? `${windowData?.environmentLabel ?? "Sandbox"} · Sample data · Offline`
      : repository.mode === "live"
        ? `${windowData?.environmentLabel ?? "Local"} · Live`
        : "API not configured";

  const leadText =
    repository.mode === "unconfigured"
      ? "Connect the gateway and control-plane API to inspect live team requests."
      : query.isError && allRequests.length === 0
        ? "Unable to load requests for this interval."
        : allRequests.length === 0
          ? "No requests were recorded in this interval."
          : needsReviewCount > 0
            ? `${allRequests.length} ${allRequests.length === 1 ? "request" : "requests"} recorded. ${needsReviewCount} ${needsReviewCount === 1 ? "response needs" : "responses need"} review.`
            : `${allRequests.length} ${allRequests.length === 1 ? "request" : "requests"} recorded. ${metrics.finalGatewayErrors} gateway ${metrics.finalGatewayErrors === 1 ? "error" : "errors"}.`;

  const lastUpdatedLabel = windowData
    ? new Date(windowData.lastUpdatedIso).toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : null;

  const totalCostSummary =
    metrics.count === 0
      ? "—"
      : metrics.pricedCount === 0 && metrics.pendingUsageCount > 0
        ? "Usage pending"
        : formatInrFromMicro(metrics.totalMicroInr);

  return (
    <AppShell
      sectionLabel={windowData?.teamLabel ?? "Support"}
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={Boolean(session?.capabilities.canViewOverview)}
    >
      {returnTo && returnTo.startsWith("/") ? (
        <div style={{ marginBottom: "12px" }}>
          <Link to={returnTo} className={styles.requestLink}>
            ← Back to overview
          </Link>
        </div>
      ) : null}
      <div className={styles.eyebrow}>
        {windowData
          ? `${windowData.teamLabel} / ${windowData.routeLabel} · ${windowData.intervalLabel}`
          : "Activity"}
      </div>

      <h1 className={styles.title}>Request activity</h1>
      <p className={styles.lead}>{leadText}</p>

      {repository.mode === "unconfigured" ? (
        <section className={styles.stateBox} aria-label="Configuration status">
          <h2 className={styles.stateTitle}>Gateway API not configured</h2>
          <p className={styles.stateBody}>
            This production build excludes synthetic sample fixtures. Start the
            local stack with <code>dev:live</code> or configure the control-plane
            API URL to inspect recorded traces.
          </p>
          <div className={styles.stateActions}>
            <VeyraButton
              label="Retry"
              variant="secondary"
              onClick={() => void query.refetch()}
            />
          </div>
        </section>
      ) : (
        <>
          <div
            className={styles.metricsRow}
            role="region"
            aria-label="Interval summary metrics"
          >
            <span className={styles.metricItem}>
              <span>p50</span>
              <span className={styles.metricValue}>
                {formatDuration(metrics.p50Ms)}
              </span>
            </span>
            <span className={styles.metricItem}>
              <span>p95</span>
              <span className={styles.metricValue}>
                {formatDuration(metrics.p95Ms)}
              </span>
            </span>
            <span className={styles.metricItem}>
              <span className={styles.metricValue}>
                {metrics.count === 0
                  ? "—"
                  : `${metrics.finalGatewayErrors} / ${metrics.count}`}
              </span>
              <span>gateway errors</span>
            </span>
            <span className={styles.metricItem}>
              <span className={styles.metricValue}>{totalCostSummary}</span>
              {metrics.pricedCount > 0 ? <span>total</span> : null}
            </span>
            {metrics.pricedCount > 0 && metrics.pendingUsageCount > 0 ? (
              <span className={styles.metricItem}>
                <span className={styles.metricValue}>
                  {metrics.pendingUsageCount}
                </span>
                <span>usage pending</span>
              </span>
            ) : null}
            <span className={styles.metricItem}>
              <span>Cache</span>
              <span className={styles.metricValue}>
                {metrics.eligibleCacheLookups === 0
                  ? "—"
                  : `${metrics.cacheHits} / ${metrics.eligibleCacheLookups} eligible`}
              </span>
            </span>
          </div>

          {query.isError ? (
            <div className={styles.errorBanner} role="alert">
              <div className={styles.errorBannerText}>
                <strong>
                  {query.error instanceof Error
                    ? query.error.message
                    : "Unable to load activity."}
                </strong>
                {lastUpdatedLabel ? (
                  <span className={styles.errorBannerMeta}>
                    Showing last known values from {lastUpdatedLabel} IST.
                  </span>
                ) : null}
              </div>
              <VeyraButton
                label="Retry"
                variant="secondary"
                onClick={() => void query.refetch()}
              />
            </div>
          ) : null}

          <div
            className={styles.toolbar}
            role="search"
            aria-label="Filter requests"
          >
            <div className={styles.filterGroup} role="group" aria-label="Status">
              {STATUS_OPTIONS.map((option) => {
                const active = filter.status === option.value;
                return (
                  <VeyraButton
                    key={option.value}
                    label={option.label}
                    variant={active ? "active" : "secondary"}
                    isPressed={active}
                    onClick={() => updateFilter({ status: option.value })}
                  />
                );
              })}
            </div>

            <div className={styles.filterGroup}>
              {availableProviders.length > 0 ? (
                <div className={styles.filterSelectWrap}>
                  <label htmlFor="provider-filter" className={styles.filterLabel}>
                    Provider
                  </label>
                  <select
                    id="provider-filter"
                    className={styles.select}
                    value={filter.provider}
                    onChange={(event) =>
                      updateFilter({
                        provider: event.target.value as "all" | ProviderId,
                      })
                    }
                  >
                    <option value="all">All providers</option>
                    {availableProviders.map((providerId) => (
                      <option key={providerId} value={providerId}>
                        {providerDisplayName(providerId)}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              {repository.mode === "live" ? (
                <VeyraButton
                  label={query.isFetching ? "Refreshing" : "Refresh"}
                  variant="secondary"
                  isDisabled={query.isFetching}
                  onClick={() => void query.refetch()}
                >
                  <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>{query.isFetching ? "Refreshing" : "Refresh"}</span>
                </VeyraButton>
              ) : null}
              {hasActiveFilter(filter) ? (
                <VeyraButton
                  label="Clear filters"
                  variant="quiet"
                  onClick={clearFilters}
                />
              ) : null}
            </div>
          </div>

          {query.isPending ? (
            <section
              className={styles.paper}
              aria-busy="true"
              aria-live="polite"
            >
              <span
                className={styles.filterLabel}
                style={{ padding: "12px 16px", display: "block" }}
              >
                Loading request activity
              </span>
              {[1, 2, 3].map((idx) => (
                <div key={idx} className={styles.skeletonRow}>
                  <div className={styles.skeletonBar} />
                  <div className={styles.skeletonBar} />
                  <div
                    className={`${styles.skeletonBar} ${styles.skeletonDesktopOnly}`}
                  />
                  <div
                    className={`${styles.skeletonBar} ${styles.skeletonDesktopOnly}`}
                  />
                  <div
                    className={`${styles.skeletonBar} ${styles.skeletonDesktopOnly}`}
                  />
                  <div
                    className={`${styles.skeletonBar} ${styles.skeletonDesktopOnly}`}
                  />
                </div>
              ))}
            </section>
          ) : allRequests.length === 0 ? (
            query.isError ? null : (
              <section className={styles.stateBox}>
                <h2 className={styles.stateTitle}>No requests yet</h2>
                <p className={styles.stateBody}>
                  No traffic was recorded for this interval. When requests are
                  ingested they will appear here with separate gateway and
                  outcome verdicts.
                </p>
                <div className={styles.stateActions}>
                  <VeyraButton
                    label="Refresh"
                    variant="secondary"
                    onClick={() => void query.refetch()}
                  />
                </div>
              </section>
            )
          ) : filteredRequests.length === 0 ? (
            <section className={styles.stateBox}>
              <h2 className={styles.stateTitle}>No matching requests</h2>
              <p className={styles.stateBody}>
                No requests in this interval match the selected status or
                provider filter.
              </p>
              <div className={styles.stateActions}>
                <VeyraButton
                  label="Clear filters"
                  variant="primary"
                  onClick={clearFilters}
                />
              </div>
            </section>
          ) : (
            <section className={styles.paper} aria-label="Recorded requests">
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    {table.getHeaderGroups().map((headerGroup) => (
                      <tr key={headerGroup.id}>
                        {headerGroup.headers.map((header) => {
                          const isNumeric = Boolean(
                            (
                              header.column.columnDef.meta as
                                | { numeric?: boolean }
                                | undefined
                            )?.numeric,
                          );
                          return (
                            <th
                              key={header.id}
                              scope="col"
                              className={isNumeric ? styles.numCol : undefined}
                            >
                              {header.isPlaceholder
                                ? null
                                : flexRender(
                                    header.column.columnDef.header,
                                    header.getContext(),
                                  )}
                            </th>
                          );
                        })}
                      </tr>
                    ))}
                  </thead>
                  <tbody>
                    {table.getRowModel().rows.map((row) => {
                      const isFlagged =
                        row.original.outcomeVerdict === "failed_verification";
                      return (
                        <tr
                          key={row.id}
                          className={isFlagged ? styles.selectedRow : undefined}
                        >
                          {row.getVisibleCells().map((cell) => {
                            const isNumeric = Boolean(
                              (
                                cell.column.columnDef.meta as
                                  | { numeric?: boolean }
                                  | undefined
                              )?.numeric,
                            );
                            const isOutcome = cell.column.id === "outcome";
                            return (
                              <td
                                key={cell.id}
                                className={
                                  isOutcome
                                    ? styles.verdictCell
                                    : isNumeric
                                      ? styles.numCol
                                      : undefined
                                }
                              >
                                {flexRender(
                                  cell.column.columnDef.cell,
                                  cell.getContext(),
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <ul className={styles.mobileList} aria-label="Request list">
                {filteredRequests.map((req) => {
                  const isFlagged =
                    req.outcomeVerdict === "failed_verification";
                  return (
                    <li
                      key={req.id}
                      className={`${styles.mobileRow} ${isFlagged ? styles.mobileRowSelected : ""}`}
                    >
                      <div className={styles.mobileRowTop}>
                        <Link
                          to={`/requests/${encodeURIComponent(req.id)}`}
                          state={{ backSearch }}
                          data-trace-link={req.id}
                          className={styles.requestLink}
                        >
                          <span className={styles.requestLinkTitle}>
                            {req.shortLabel}
                          </span>
                          <span className={styles.requestDot} aria-hidden="true">
                            ·
                          </span>
                          <span className={styles.requestId}>{req.id}</span>
                        </Link>
                      </div>
                      <StatusMark
                        tone={verdictTone(req)}
                        label={req.outcomeLabel}
                      />
                      <div className={styles.mobileMetaLine}>
                        <span>{req.timeOnlyIst} IST</span>
                        <span>
                          {req.finalProvider
                            ? providerDisplayName(req.finalProvider)
                            : "No attempt"}
                          {req.usedFallback ? " via fallback" : ""}
                          {req.policyDecision === "blocked_topic"
                            ? " · policy blocked"
                            : req.schemaValidationStatus === "invalid_repaired"
                              ? " · repaired"
                              : req.schemaValidationStatus === "invalid_failed"
                                ? " · schema failed"
                                : ""}
                        </span>
                        <span>{formatDuration(req.totalDurationMs)}</span>
                        <span>{formatCostCell(req)}</span>
                      </div>
                      <details className={styles.mobileDetails}>
                        <summary className={styles.mobileSummary}>
                          <ChevronRight
                            size={16}
                            strokeWidth={1.75}
                            className={styles.disclosureChevron}
                            aria-hidden="true"
                          />
                          <span>Request details</span>
                        </summary>
                        <dl className={styles.mobileDetailGrid}>
                          {req.promptName || req.promptVersion ? (
                            <>
                              <dt>Prompt</dt>
                              <dd>
                                {[req.promptName, req.promptVersion]
                                  .filter(Boolean)
                                  .join(" ")}
                              </dd>
                            </>
                          ) : null}
                          <dt>Tokens</dt>
                          <dd>
                            {req.totalTokens === null
                              ? "Usage pending"
                              : formatInteger(req.totalTokens)}
                          </dd>
                          <dt>Cache</dt>
                          <dd>{formatCacheDecision(req.cacheDecision)}</dd>
                          <dt>Redaction</dt>
                          <dd>
                            {req.redactedCategories.length === 0
                              ? "None"
                              : req.redactedCategories
                                  .map((item) => `${item.count} ${item.label}`)
                                  .join(", ")}
                          </dd>
                        </dl>
                      </details>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <footer className={styles.footer}>
            <span>
              {windowData?.promptVersionLabel
                ? `Current prompt · ${windowData.promptVersionLabel}`
                : windowData?.environmentLabel ?? "Local"}
            </span>
            <span className={styles.footerNote}>
              {windowData?.coverageLabel ?? "Async trace ingestion"}
            </span>
            {windowData?.nextCursor ? (
              <VeyraButton
                label="Next page"
                variant="secondary"
                onClick={() => {
                  const next = new URLSearchParams(searchParams);
                  next.set("cursor", windowData.nextCursor ?? "");
                  setSearchParams(next, { replace: false });
                }}
              />
            ) : null}
          </footer>
        </>
      )}
    </AppShell>
  );
}
