import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ChevronRight, RefreshCw } from "lucide-react";
import {
  formatDuration,
  formatInrFromMicro,
  formatInteger,
  type OverviewBucket,
  type TeamOverviewRow,
  type WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  ApiAccessError,
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import styles from "./OverviewPage.module.css";

interface OverviewPageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

type TeamSortKey = "spend" | "errors" | "p95";

const PAGE_SIZE = 10;

function defaultRange(hours: 1 | 24): { from: string; to: string } {
  const toMs = Date.now();
  const fromMs = toMs - hours * 60 * 60 * 1000;
  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  };
}

function buildActivityUrl(params: {
  team?: string | null;
  from: string;
  to: string;
  outcome?: string;
  returnTo: string;
}): string {
  const sp = new URLSearchParams();
  sp.set("team", params.team && params.team !== "all" ? params.team : "all");
  sp.set("from", params.from);
  sp.set("to", params.to);
  if (params.outcome && params.outcome !== "all") sp.set("outcome", params.outcome);
  sp.set("returnTo", params.returnTo);
  return `/activity?${sp.toString()}`;
}

export function OverviewPage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: OverviewPageProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showBucketTable, setShowBucketTable] = useState(false);

  const selectedTeam = searchParams.get("team") || null;
  const sortKey = (searchParams.get("sort") as TeamSortKey | null) ?? "spend";
  const rangeParam = searchParams.get("range") === "24h" ? "24h" : "1h";
  const teamSearch = searchParams.get("q") ?? "";
  const pageRaw = Number(searchParams.get("page") ?? "1");
  const currentPage = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;

  // Keep absolute UTC [from, to) pinned in URL once loaded so investigation never drifts.
  const initialDefault = useMemo(
    () => defaultRange(rangeParam === "24h" ? 24 : 1),
    [rangeParam],
  );
  const fromIso = searchParams.get("from") ?? initialDefault.from;
  const toIso = searchParams.get("to") ?? initialDefault.to;

  const canFetchOverview = repository.getOverview !== undefined;

  const query = useQuery({
    queryKey: [
      "overview",
      repository.mode,
      session?.userId ?? "anon",
      selectedTeam ?? "all",
      fromIso,
      toIso,
    ],
    enabled: canFetchOverview && (!session || session.capabilities.canViewOverview),
    queryFn: ({ signal }) => {
      if (!repository.getOverview) {
        throw new Error("Overview API is not configured.");
      }
      return repository.getOverview({
        from: fromIso,
        to: toIso,
        team: selectedTeam,
        buckets: 12,
        signal,
      });
    },
    placeholderData: (prev) => prev,
    retry: false,
  });

  useEffect(() => {
    document.title = "Veyra · Overview";
  }, []);

  const data = query.data ?? null;
  const returnTo = `/overview${searchParams.toString() ? `?${searchParams.toString()}` : ""}`;

  // Global metrics ALWAYS come from `data`, NEVER recomputed from filtered/paginated rows.
  const filteredAndSortedTeams = useMemo<readonly TeamOverviewRow[]>(() => {
    const q = teamSearch.trim().toLowerCase();
    const rows = (data?.teams ?? []).filter(
      (r) =>
        !q ||
        r.teamName.toLowerCase().includes(q) ||
        r.teamSlug.toLowerCase().includes(q),
    );
    rows.sort((a, b) => {
      if (sortKey === "errors") {
        return b.errorCount - a.errorCount || b.settledMicroInr - a.settledMicroInr;
      }
      if (sortKey === "p95") {
        return (b.p95Ms ?? -1) - (a.p95Ms ?? -1) || b.settledMicroInr - a.settledMicroInr;
      }
      return (
        b.settledMicroInr - a.settledMicroInr ||
        b.requestCount - a.requestCount ||
        a.teamName.localeCompare(b.teamName)
      );
    });
    return rows;
  }, [data?.teams, sortKey, teamSearch]);

  const totalPages = Math.max(1, Math.ceil(filteredAndSortedTeams.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const visibleTeams = filteredAndSortedTeams.slice(pageStart, pageStart + PAGE_SIZE);

  const setRangeHours = (hours: 1 | 24) => {
    const nextRange = defaultRange(hours);
    const next = new URLSearchParams(searchParams);
    next.set("range", hours === 24 ? "24h" : "1h");
    next.set("from", nextRange.from);
    next.set("to", nextRange.to);
    next.delete("page");
    setSearchParams(next, { replace: false });
  };

  const handleRefresh = () => {
    const hours: 1 | 24 = rangeParam === "24h" ? 24 : 1;
    const nextRange = defaultRange(hours);
    const next = new URLSearchParams(searchParams);
    next.set("from", nextRange.from);
    next.set("to", nextRange.to);
    setSearchParams(next, { replace: true });
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
  };

  const handleTeamChange = (slug: string | null) => {
    queryClient.removeQueries({ queryKey: ["activity"] });
    const next = new URLSearchParams(searchParams);
    if (slug) next.set("team", slug);
    else next.delete("team");
    next.delete("page");
    setSearchParams(next, { replace: false });
  };

  const setSort = (nextSort: TeamSortKey) => {
    const next = new URLSearchParams(searchParams);
    next.set("sort", nextSort);
    next.delete("page");
    setSearchParams(next, { replace: true });
  };

  const setSearch = (q: string) => {
    const next = new URLSearchParams(searchParams);
    if (q) next.set("q", q);
    else next.delete("q");
    next.delete("page");
    setSearchParams(next, { replace: true });
  };

  const setPage = (p: number) => {
    const next = new URLSearchParams(searchParams);
    next.set("page", String(p));
    setSearchParams(next, { replace: false });
  };

  const modeBadge = data?.isSimulated
    ? `${data.environmentLabel} · Simulation`
    : repository.mode === "live"
      ? `${session?.environment ?? data?.environmentLabel ?? "Local"} · Live`
      : "API not configured";

  const updatedLabel = data
    ? `Updated ${new Date(data.lastUpdatedIso).toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      })} IST`
    : null;

  const openBucket = (bucket: OverviewBucket) => {
    if (!bucket.observed || !session?.capabilities.canViewPrivateTraces) return;
    void navigate(
      buildActivityUrl({
        team: selectedTeam,
        from: bucket.startIso,
        to: bucket.endIso,
        returnTo,
      }),
    );
  };

  // Signed-out simulation selector
  if (!session && query.error instanceof ApiAccessError && query.error.status === 401) {
    return (
      <AppShell sectionLabel="Sign in" modeBadge={modeBadge} showSubnav={false}>
        <section className={styles.stateBox}>
          <h1 className={styles.stateTitle}>Sign in to Veyra</h1>
          <p className={styles.stateBody}>
            {personas && personas.length > 0
              ? "Select a local simulation role to inspect workspace overview, teams, and investigation flows. Simulation sessions are loopback-only and never represent production credentials."
              : "Authentication is required to view workspace overview metrics."}
          </p>
          {personas && personas.length > 0 && onPersonaSelect ? (
            <div className={styles.controls} style={{ marginTop: "16px" }}>
              {personas.map((p) => (
                <VeyraButton
                  key={p.id}
                  label={p.label}
                  variant={p.id === "operator" ? "primary" : "secondary"}
                  onClick={() => onPersonaSelect(p.id)}
                />
              ))}
            </div>
          ) : null}
        </section>
      </AppShell>
    );
  }

  // Unassigned / denied state
  if (
    (session && !session.capabilities.canViewOverview) ||
    (query.error instanceof ApiAccessError && query.error.status === 403)
  ) {
    return (
      <AppShell
        sectionLabel="Unassigned"
        modeBadge={modeBadge}
        session={session ?? null}
        {...(personas ? { personas } : {})}
        {...(onPersonaSelect ? { onPersonaSelect } : {})}
        {...(onLogout ? { onLogout } : {})}
        showSubnav={false}
      >
        <section className={styles.stateBox} role="alert">
          <h1 className={styles.stateTitle}>Workspace access required</h1>
          <p className={styles.stateBody}>
            Your account is authenticated but has not been assigned to a team or
            operator role yet. Contact a platform owner to grant membership.
          </p>
        </section>
      </AppShell>
    );
  }

  if (!canFetchOverview) {
    return (
      <AppShell sectionLabel="Overview" modeBadge={modeBadge} showSubnav={false}>
        <section className={styles.stateBox}>
          <h1 className={styles.stateTitle}>Overview API not configured</h1>
          <p className={styles.stateBody}>
            Run the local simulation (<code>sim:04b</code>) or connect the
            control-plane API to view workspace overview metrics.
          </p>
        </section>
      </AppShell>
    );
  }

  const maxBucketTotal = Math.max(
    1,
    ...(data?.buckets ?? []).map(
      (b) => b.deliveredDirect + b.recoveredFallback + b.failedInterrupted,
    ),
  );
  const canDrill = Boolean(session?.capabilities.canViewPrivateTraces);

  return (
    <AppShell
      sectionLabel={data?.scopeLabel ?? "All teams"}
      modeBadge={modeBadge}
      updatedLabel={updatedLabel}
      session={session ?? null}
      selectedTeamSlug={selectedTeam}
      onTeamChange={handleTeamChange}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <h1 className={styles.title}>Service health</h1>
        <div className={styles.controls} role="group" aria-label="Time window controls">
          <VeyraButton
            label="Last hour"
            variant={rangeParam === "1h" ? "active" : "secondary"}
            isPressed={rangeParam === "1h"}
            onClick={() => setRangeHours(1)}
          />
          <VeyraButton
            label="24 hours"
            variant={rangeParam === "24h" ? "active" : "secondary"}
            isPressed={rangeParam === "24h"}
            onClick={() => setRangeHours(24)}
          />
          <VeyraButton
            label={query.isFetching ? "Refreshing" : "Refresh"}
            variant="secondary"
            isDisabled={query.isFetching}
            onClick={handleRefresh}
          >
            <span className={styles.refreshInner}>
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{query.isFetching ? "Refreshing" : "Refresh"}</span>
            </span>
          </VeyraButton>
        </div>
      </div>

      {query.isError ? (
        <div className={styles.errorBanner} role="alert">
          <span>
            {query.error instanceof Error
              ? query.error.message
              : "Could not load overview metrics."}
          </span>
          <VeyraButton label="Retry" variant="secondary" onClick={handleRefresh} />
        </div>
      ) : null}

      {data ? (
        <>
          {data.hasCoverageGap ? (
            <div className={styles.coverageBanner} role="status">
              <div className={styles.coverageLead}>
                <strong>Request counts are incomplete.</strong> Spend comes from the billing ledger.
              </div>
              <details className={styles.coverageDetails}>
                <summary className={styles.coverageSummary}>
                  <ChevronRight size={14} strokeWidth={1.75} className={styles.chevron} aria-hidden="true" />
                  <span>Coverage details</span>
                </summary>
                <p className={styles.coverageDetailText}>
                  {data.coverageNote ? `${data.coverageNote} · ` : ""}
                  {data.accountingBasisNote}
                </p>
              </details>
            </div>
          ) : null}

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "8px 24px",
              padding: "10px 0",
              borderTop: "1px solid var(--veyra-divider)",
              borderBottom: "1px solid var(--veyra-divider)",
              margin: "12px 0",
              fontSize: "13px",
              fontVariantNumeric: "tabular-nums",
            }}
            data-testid="overview-cache-strip"
          >
            <span>
              <strong>Cache hit rate:</strong>{" "}
              {data.cacheStats && data.cacheStats.hitRate !== null
                ? `${Math.round(data.cacheStats.hitRate * 100)}% (${data.cacheStats.hits}/${data.cacheStats.eligibleLookups})`
                : "—"}
            </span>
            <span style={{ color: "var(--veyra-secondary)" }}>
              Hits: {data.cacheStats?.hits ?? 0} · Misses: {data.cacheStats?.misses ?? 0} ·
              Bypassed: {data.cacheStats?.bypassedCount ?? 0} · Unavailable:{" "}
              {data.cacheStats?.unavailableCount ?? 0} · Calls avoided:{" "}
              {data.cacheStats?.providerCallsAvoided ?? 0}
            </span>
          </div>

          <p className={styles.summary}>
            {data.totalRequests === 0 ? (
              "No requests recorded in this UTC interval."
            ) : (
              <>
                {canDrill && data.failedInterrupted > 0 ? (
                  <Link
                    to={buildActivityUrl({
                      team: selectedTeam,
                      from: data.fromIso,
                      to: data.toIso,
                      outcome: "failed_interrupted",
                      returnTo,
                    })}
                    className={styles.inlineLink}
                  >
                    {formatInteger(data.failedInterrupted)} failed
                  </Link>
                ) : (
                  <>{formatInteger(data.failedInterrupted)} failed</>
                )}
                {data.blockedCount > 0 ? (
                  <>
                    {", including "}
                    {canDrill ? (
                      <Link
                        to={buildActivityUrl({
                          team: selectedTeam,
                          from: data.fromIso,
                          to: data.toIso,
                          outcome: "blocked_topic",
                          returnTo,
                        })}
                        className={styles.inlineLink}
                      >
                        {formatInteger(data.blockedCount)} blocked by policy
                      </Link>
                    ) : (
                      <>{formatInteger(data.blockedCount)} blocked by policy</>
                    )}
                  </>
                ) : null}
                {". "}
                {data.recoveredFallback > 0 ? (
                  canDrill ? (
                    <Link
                      to={buildActivityUrl({
                        team: selectedTeam,
                        from: data.fromIso,
                        to: data.toIso,
                        outcome: "recovered_fallback",
                        returnTo,
                      })}
                      className={styles.inlineLink}
                    >
                      Fallback recovered {formatInteger(data.recoveredFallback)}{" "}
                      other {data.recoveredFallback === 1 ? "request" : "requests"}
                    </Link>
                  ) : (
                    <>
                      Fallback recovered {formatInteger(data.recoveredFallback)}{" "}
                      other {data.recoveredFallback === 1 ? "request" : "requests"}
                    </>
                  )
                ) : (
                  "No fallback recoveries in this interval"
                )}
                .
              </>
            )}
          </p>

          {session && !session.capabilities.canViewPrivateTraces ? (
            <p className={styles.restrictedNote}>
              Aggregate-only viewer: team counts and spend are visible, while links
              to individual private traces are withheld.
            </p>
          ) : null}

          <hr className={styles.rule} />

          {/* Summary strip ABOVE chart including authoritative settled spend, pending holds & unpriced attempts */}
          <div
            className={styles.metricsStrip}
            role="region"
            aria-label="Service health and expenditure metrics"
          >
            <span className={styles.metricPair}>
              <span className={styles.metricValue}>
                {formatInteger(data.totalRequests)}
              </span>
              <span>requests</span>
            </span>
            <span className={styles.metricPair}>
              <span>p50</span>
              <span className={styles.metricValue}>
                {formatDuration(data.p50Ms)}
              </span>
            </span>
            <span className={styles.metricPair}>
              <span>p95</span>
              <span className={styles.metricValue}>
                {formatDuration(data.p95Ms)}
              </span>
            </span>
            <span className={styles.metricPair}>
              <span className={styles.metricValue}>
                {data.totalRequests === 0
                  ? "—"
                  : `${formatInteger(data.failedInterrupted)}/${formatInteger(data.totalRequests)}`}
              </span>
              <span>errors</span>
            </span>
            <span className={styles.metricPair}>
              <span>Settled</span>
              <span className={styles.metricValue}>
                {formatInrFromMicro(data.settledMicroInr)}
              </span>
            </span>
            <span className={styles.metricPair}>
              <span className={styles.metricValue}>
                {formatInteger(data.pendingHoldCount)}
              </span>
              <span>pending {data.pendingHoldCount === 1 ? "hold" : "holds"}</span>
            </span>
            <span className={styles.metricPair}>
              <span className={styles.metricValue}>
                {formatInteger(data.unpricedAttemptCount)}
              </span>
              <span>unpriced</span>
            </span>
          </div>
          {!data.hasCoverageGap ? (
            <details className={styles.coverageDetailsStandalone}>
              <summary className={styles.coverageSummary}>
                <ChevronRight size={14} strokeWidth={1.75} className={styles.chevron} aria-hidden="true" />
                <span>Coverage details</span>
              </summary>
              <p className={styles.coverageDetailText}>{data.accountingBasisNote}</p>
            </details>
          ) : null}

          <hr className={styles.rule} />

          <section aria-labelledby="outcome-chart-heading">
            <div className={styles.sectionHeader}>
              <h2 id="outcome-chart-heading" className={styles.sectionTitle}>
                Requests by outcome
              </h2>
              <div className={styles.sectionMeta}>
                <span>{data.intervalLabelIst}</span>
                <VeyraButton
                  label={showBucketTable ? "Chart view" : "Table view"}
                  variant="quiet"
                  onClick={() => setShowBucketTable((v) => !v)}
                />
              </div>
            </div>

            <div className={styles.legend}>
              <span className={styles.legendItem}>
                <span className={`${styles.swatch} ${styles.swatchDirect}`} aria-hidden="true" />
                Delivered directly
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.swatch} ${styles.swatchFallback}`} aria-hidden="true" />
                Recovered via fallback
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.swatch} ${styles.swatchError}`} aria-hidden="true" />
                Failed or interrupted
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.swatch} ${styles.swatchUnobserved}`} aria-hidden="true" />
                Unobserved interval
              </span>
            </div>

            {showBucketTable ? (
              <div className={styles.tablePaper}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Bucket (IST)</th>
                      <th scope="col" className={styles.numCol}>Status</th>
                      <th scope="col" className={styles.numCol}>Direct</th>
                      <th scope="col" className={styles.numCol}>Recovered</th>
                      <th scope="col" className={styles.numCol}>Failed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.buckets.map((b) => (
                      <tr key={b.startIso}>
                        <td>{b.labelIst}</td>
                        <td className={styles.numCol}>
                          {b.observed ? "Observed" : "Unobserved"}
                        </td>
                        <td className={styles.numCol}>
                          {b.observed ? b.deliveredDirect : "—"}
                        </td>
                        <td className={styles.numCol}>
                          {b.observed ? b.recoveredFallback : "—"}
                        </td>
                        <td className={styles.numCol}>
                          {b.observed ? b.failedInterrupted : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              /* Native HTML axis labels at >= 12 CSS px independent of scaled SVG geometry */
              <div className={styles.chartPaper}>
                <div className={styles.chartLayout}>
                  <div className={styles.yAxis} aria-hidden="true">
                    <span>{maxBucketTotal}</span>
                    <span>0</span>
                  </div>
                  <div className={styles.chartPlotWrap}>
                    <svg
                      className={styles.chartSvg}
                      viewBox="0 0 600 128"
                      preserveAspectRatio="none"
                      role="group"
                      aria-label="Stacked request outcome timeline in IST"
                    >
                      {[0, 0.5, 1].map((frac) => {
                        const y = 120 - frac * 112;
                        return (
                          <line
                            key={frac}
                            x1="0"
                            x2="600"
                            y1={y}
                            y2={y}
                            stroke="#DADCD5"
                            strokeWidth="1"
                            vectorEffect="non-scaling-stroke"
                          />
                        );
                      })}
                      {data.buckets.map((bucket, idx) => {
                        const slotW = 600 / Math.max(1, data.buckets.length);
                        const barW = Math.max(14, Math.min(36, slotW - 10));
                        const x = idx * slotW + (slotW - barW) / 2;
                        const chartH = 112;
                        const baseY = 120;

                        const directH = (bucket.deliveredDirect / maxBucketTotal) * chartH;
                        const fallbackH = (bucket.recoveredFallback / maxBucketTotal) * chartH;
                        const errH = (bucket.failedInterrupted / maxBucketTotal) * chartH;
                        const label = bucket.observed
                          ? `${bucket.labelIst} IST: ${bucket.deliveredDirect} direct, ${bucket.recoveredFallback} recovered, ${bucket.failedInterrupted} failed`
                          : `${bucket.labelIst} IST: unobserved interval`;

                        return (
                          <g
                            key={bucket.startIso}
                            data-testid={`outcome-bucket-${idx}`}
                            className={bucket.observed && canDrill ? styles.barGroup : undefined}
                            role={bucket.observed && canDrill ? "button" : "img"}
                            tabIndex={bucket.observed && canDrill ? 0 : -1}
                            aria-label={label}
                            onClick={() => openBucket(bucket)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                openBucket(bucket);
                              }
                            }}
                          >
                            {!bucket.observed ? (
                              <rect
                                x={x}
                                y={baseY - chartH}
                                width={barW}
                                height={chartH}
                                fill="#F8F8F4"
                                stroke="#565D57"
                                strokeWidth="1"
                                strokeDasharray="3 3"
                                vectorEffect="non-scaling-stroke"
                              />
                            ) : (
                              <>
                                <rect
                                  x={x - 3}
                                  y={baseY - chartH - 3}
                                  width={barW + 6}
                                  height={chartH + 6}
                                  rx="2"
                                  className={styles.barFocusOutline}
                                />
                                {directH > 0 ? (
                                  <rect
                                    x={x}
                                    y={baseY - directH}
                                    width={barW}
                                    height={directH}
                                    fill="#17634B"
                                    stroke="#FFFFFF"
                                    strokeWidth="1"
                                    vectorEffect="non-scaling-stroke"
                                  />
                                ) : null}
                                {fallbackH > 0 ? (
                                  <rect
                                    x={x}
                                    y={baseY - directH - fallbackH}
                                    width={barW}
                                    height={fallbackH}
                                    fill="#B86B1A"
                                    stroke="#FFFFFF"
                                    strokeWidth="1"
                                    vectorEffect="non-scaling-stroke"
                                  />
                                ) : null}
                                {errH > 0 ? (
                                  <rect
                                    x={x}
                                    y={baseY - directH - fallbackH - errH}
                                    width={barW}
                                    height={errH}
                                    fill="#983324"
                                    stroke="#FFFFFF"
                                    strokeWidth="1"
                                    vectorEffect="non-scaling-stroke"
                                  />
                                ) : null}
                              </>
                            )}
                          </g>
                        );
                      })}
                    </svg>
                    {data.buckets.length > 0 ? (
                      <div className={styles.xAxis} aria-hidden="true">
                        <span>{data.buckets[0]?.labelIst}</span>
                        {data.buckets.length >= 3 ? (
                          <span className={styles.xAxisMid}>
                            {data.buckets[Math.floor((data.buckets.length - 1) / 2)]?.labelIst}
                          </span>
                        ) : null}
                        <span>{data.buckets[data.buckets.length - 1]?.labelIst}</span>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            )}
          </section>

          <hr className={styles.rule} />

          <section aria-labelledby="teams-table-heading">
            <div className={styles.sectionHeader}>
              <h2 id="teams-table-heading" className={styles.sectionTitle}>
                Teams
              </h2>
              <div className={styles.teamControls}>
                <label className={styles.controlLabel}>
                  <span className={styles.srOnly}>Search teams</span>
                  <input
                    type="search"
                    placeholder="Search teams"
                    value={teamSearch}
                    onChange={(e) => setSearch(e.target.value)}
                    className={styles.searchInput}
                  />
                </label>
                <label className={styles.controlLabel}>
                  <span className={styles.srOnly}>Sort teams</span>
                  <select
                    aria-label="Sort teams"
                    value={sortKey}
                    onChange={(e) => setSort(e.target.value as TeamSortKey)}
                    className={styles.sortSelect}
                  >
                    <option value="spend">Sort: Settled spend</option>
                    <option value="errors">Sort: Errors</option>
                    <option value="p95">Sort: p95 latency</option>
                  </select>
                </label>
              </div>
            </div>

            {visibleTeams.length === 0 ? (
              <div className={styles.stateBox}>
                <h3 className={styles.stateTitle}>No matching teams</h3>
                <p className={styles.stateBody}>
                  No teams in scope match “{teamSearch}”.
                </p>
              </div>
            ) : (
              <div className={styles.tablePaper}>
                <div className={styles.tableWrapDesktop}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th scope="col">Team</th>
                        <th scope="col" className={styles.numCol}>Requests</th>
                        <th scope="col" className={styles.numCol}>
                          <button
                            type="button"
                            className={`${styles.sortButton} ${sortKey === "errors" ? styles.sortActive : ""}`}
                            onClick={() => setSort("errors")}
                          >
                            Errors
                          </button>
                        </th>
                        <th scope="col" className={styles.numCol}>Recovered</th>
                        <th scope="col" className={styles.numCol}>
                          <button
                            type="button"
                            className={`${styles.sortButton} ${sortKey === "p95" ? styles.sortActive : ""}`}
                            onClick={() => setSort("p95")}
                          >
                            p95
                          </button>
                        </th>
                        <th scope="col" className={styles.numCol}>
                          <button
                            type="button"
                            className={`${styles.sortButton} ${sortKey === "spend" ? styles.sortActive : ""}`}
                            onClick={() => setSort("spend")}
                          >
                            Settled
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleTeams.map((row) => (
                        <tr key={row.teamId}>
                          <td className={styles.teamNameCell}>
                            {row.canOpenTraces ? (
                              <Link
                                to={buildActivityUrl({
                                  team: row.teamSlug,
                                  from: data.fromIso,
                                  to: data.toIso,
                                  returnTo,
                                })}
                                className={styles.teamLink}
                              >
                                {row.teamName}
                              </Link>
                            ) : (
                              <span>{row.teamName}</span>
                            )}
                          </td>
                          <td className={styles.numCol}>
                            {formatInteger(row.requestCount)}
                          </td>
                          <td className={styles.numCol}>
                            {row.canOpenTraces && row.errorCount > 0 ? (
                              <Link
                                to={buildActivityUrl({
                                  team: row.teamSlug,
                                  from: data.fromIso,
                                  to: data.toIso,
                                  outcome: "failed_interrupted",
                                  returnTo,
                                })}
                                className={styles.errorCellLink}
                              >
                                {formatInteger(row.errorCount)}
                              </Link>
                            ) : (
                              formatInteger(row.errorCount)
                            )}
                          </td>
                          <td className={styles.numCol}>
                            {formatInteger(row.recoveredCount)}
                          </td>
                          <td className={styles.numCol}>
                            {formatDuration(row.p95Ms)}
                          </td>
                          <td className={styles.numCol}>
                            {formatInrFromMicro(row.settledMicroInr)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <ul className={styles.mobileList} aria-label="Team performance summaries">
                  {visibleTeams.map((row) => (
                    <li key={row.teamId} className={styles.mobileCard}>
                      <div className={styles.mobileCardHead}>
                        {row.canOpenTraces ? (
                          <Link
                            to={buildActivityUrl({
                              team: row.teamSlug,
                              from: data.fromIso,
                              to: data.toIso,
                              returnTo,
                            })}
                            className={styles.teamLink}
                          >
                            {row.teamName}
                          </Link>
                        ) : (
                          <strong>{row.teamName}</strong>
                        )}
                        <span className={styles.numCol}>
                          {formatInrFromMicro(row.settledMicroInr)}
                        </span>
                      </div>
                      <div className={styles.mobileCardMeta}>
                        <span>{formatInteger(row.requestCount)} req</span>
                        <span>{formatInteger(row.errorCount)} errors</span>
                        <span>{formatInteger(row.recoveredCount)} recovered</span>
                        <span>p95 {formatDuration(row.p95Ms)}</span>
                      </div>
                      <details className={styles.mobileDetails}>
                        <summary className={styles.mobileSummary}>
                          Team breakdown
                        </summary>
                        <dl className={styles.mobileDetailGrid}>
                          <dt>p50 latency</dt>
                          <dd>{formatDuration(row.p50Ms)}</dd>
                          <dt>Policy blocked</dt>
                          <dd>{formatInteger(row.blockedCount)}</dd>
                          <dt>Schema repaired</dt>
                          <dd>{formatInteger(row.repairedCount)}</dd>
                          <dt>Pending holds</dt>
                          <dd>{formatInteger(row.pendingHoldCount)}</dd>
                          <dt>Unpriced attempts</dt>
                          <dd>{formatInteger(row.unpricedAttemptCount)}</dd>
                        </dl>
                      </details>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className={styles.paginationRow}>
              <span className={styles.paginationMeta}>
                Showing {filteredAndSortedTeams.length === 0 ? 0 : pageStart + 1}–
                {Math.min(pageStart + PAGE_SIZE, filteredAndSortedTeams.length)} of{" "}
                {filteredAndSortedTeams.length} teams
              </span>
              {totalPages > 1 ? (
                <div className={styles.controls}>
                  <VeyraButton
                    label="Previous"
                    variant="secondary"
                    isDisabled={safePage <= 1}
                    onClick={() => setPage(safePage - 1)}
                  />
                  <span className={styles.paginationMeta}>
                    Page {safePage} / {totalPages}
                  </span>
                  <VeyraButton
                    label="Next"
                    variant="secondary"
                    isDisabled={safePage >= totalPages}
                    onClick={() => setPage(safePage + 1)}
                  />
                </div>
              ) : null}
            </div>
          </section>
        </>
      ) : query.isPending ? (
        <section className={styles.stateBox} aria-busy="true">
          <h2 className={styles.stateTitle}>Loading service health</h2>
          <p className={styles.stateBody}>
            Aggregating terminal request outcomes and authoritative ledger totals.
          </p>
        </section>
      ) : null}
    </AppShell>
  );
}
