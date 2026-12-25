import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useParams } from "react-router-dom";
import { ArrowLeft, ChevronRight } from "lucide-react";
import {
  formatCacheDecision,
  formatDuration,
  formatDurationMs,
  formatInrFromMicro,
  formatInteger,
  providerDisplayName,
  type WorkspaceSession,
} from "@veyra/contracts";
import { StatusMark, VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import styles from "./TracePage.module.css";

interface TracePageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

interface TraceLocationState {
  backSearch?: string;
}

export function TracePage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: TracePageProps) {
  const { id = "" } = useParams<{ id: string }>();
  const location = useLocation();
  const state = location.state as TraceLocationState | null;
  const backSearch = state?.backSearch ?? "";

  const query = useQuery({
    queryKey: ["trace", repository.mode, id],
    queryFn: ({ signal }) => repository.getTrace(id, { signal }),
    retry: false,
  });

  const trace = query.data?.trace ?? null;
  const windowMeta = query.data?.windowMeta ?? null;

  useEffect(() => {
    document.title = id ? `Veyra · Trace ${id}` : "Veyra · Trace";
    window.scrollTo(0, 0);
  }, [id]);

  const modeBadge =
    repository.mode === "sample"
      ? `${trace?.environment ?? windowMeta?.environmentLabel ?? "Sandbox"} · Sample data · Offline`
      : repository.mode === "live"
        ? `${trace?.environment ?? windowMeta?.environmentLabel ?? "Local"} · Live`
        : "API not configured";

  const backTarget = {
    pathname: backSearch.includes("returnTo=") || backSearch.includes("from=") ? "/activity" : "/",
    search: backSearch,
  };

  if (repository.mode === "unconfigured") {
    return (
      <AppShell sectionLabel="Activity" modeBadge={modeBadge}>
        <Link to={backTarget} className={styles.backLink}>
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>Activity</span>
        </Link>
        <section className={styles.stateBox}>
          <h1 className={styles.stateTitle}>Gateway API not configured</h1>
          <p className={styles.stateBody}>
            This production build excludes synthetic sample traces. Configure the
            control-plane API URL to inspect request {id}.
          </p>
          <div className={styles.stateActions}>
            <VeyraButton
              label="Retry"
              variant="secondary"
              onClick={() => void query.refetch()}
            />
          </div>
        </section>
      </AppShell>
    );
  }

  if (query.isPending) {
    return (
      <AppShell
        sectionLabel={windowMeta?.teamLabel ?? "Support"}
        modeBadge={modeBadge}
      >
        <Link to={backTarget} className={styles.backLink}>
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>Activity</span>
        </Link>
        <section className={styles.stateBox} aria-busy="true" aria-live="polite">
          <h1 className={styles.stateTitle}>Loading trace {id}</h1>
          <p className={styles.stateBody}>
            Fetching sanitized routing attempts and outcome evidence.
          </p>
        </section>
      </AppShell>
    );
  }

  if (query.isError) {
    return (
      <AppShell
        sectionLabel={windowMeta?.teamLabel ?? "Support"}
        modeBadge={modeBadge}
      >
        <Link to={backTarget} className={styles.backLink}>
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>Activity</span>
        </Link>
        <section className={styles.stateBox} role="alert">
          <h1 className={styles.stateTitle}>Could not load trace {id}</h1>
          <p className={styles.stateBody}>
            {query.error instanceof Error
              ? query.error.message
              : "The trace lookup failed."}
          </p>
          <div className={styles.stateActions}>
            <VeyraButton
              label="Retry"
              variant="primary"
              onClick={() => void query.refetch()}
            />
          </div>
        </section>
      </AppShell>
    );
  }

  if (!trace) {
    return (
      <AppShell
        sectionLabel={windowMeta?.teamLabel ?? "Support"}
        modeBadge={modeBadge}
      >
        <Link
          to={backTarget}
          state={{ restoreTraceId: id }}
          className={styles.backLink}
        >
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>Activity</span>
        </Link>
        <section className={styles.stateBox}>
          <h1 className={styles.stateTitle}>Trace {id} was not found</h1>
          <p className={styles.stateBody}>
            {repository.mode === "live"
              ? "No trace matches this identifier for the current team. If the request just completed, wait briefly for async trace ingestion or return to Activity."
              : "No recorded request matches this identifier in the current offline sample window. Check the request ID or return to Support activity."}
          </p>
          <div className={styles.stateActions}>
            <Link to={backTarget} className="veyra-btn veyra-btn-primary">
              Return to activity
            </Link>
          </div>
        </section>
      </AppShell>
    );
  }

  const attemptSum = trace.attempts.reduce(
    (sum, att) => sum + att.durationMs,
    0,
  );
  const timelineDenominator = Math.max(attemptSum, trace.totalDurationMs, 1);

  const timelineAriaLabel =
    trace.attempts.length === 0
      ? `No provider attempt executed. Total duration ${formatDuration(trace.totalDurationMs)}.`
      : `Request timeline totaling ${formatDuration(trace.totalDurationMs)}: ${trace.attempts
          .map(
            (att) =>
              `${providerDisplayName(att.provider)} status ${att.statusCode} in ${formatDurationMs(att.durationMs)}${att.isFallback ? " via fallback" : ""}`,
          )
          .join(", then ")}.`;

  const gatewayTone =
    trace.gatewayStatus === "delivered" ? "success" : "failure";

  const outcomeTone =
    trace.outcomeVerdict === "verified"
      ? "success"
      : trace.outcomeVerdict === "failed_verification"
        ? "failure"
        : "unverified";

  const redactionSummary =
    trace.redactedCategories.length === 0
      ? "None detected"
      : trace.redactedCategories
          .map((item) => `${item.count} ${item.label.toLowerCase()} masked`)
          .join(", ");

  const metaParts = [trace.id];
  if (trace.promptName || trace.promptVersion) {
    metaParts.push(
      [trace.promptName, trace.promptVersion].filter(Boolean).join(" "),
    );
  }
  metaParts.push(trace.timestampIst);
  if (trace.isSyntheticFixture) {
    metaParts.push("Sample fixture");
  }

  const tokenSummary =
    trace.totalTokens === null
      ? trace.costStatus === "confirmed_zero"
        ? "0 tokens"
        : "Usage pending"
      : `${formatInteger(trace.totalTokens)} tokens`;

  const formatSchemaStatus = (status: typeof trace.schemaValidationStatus): string => {
    switch (status) {
      case "valid":
        return "Valid on first pass";
      case "invalid_repaired":
        return "Invalid · Repaired";
      case "invalid_failed":
        return "Invalid · Repair failed";
      case "refused":
        return "Refused (no repair)";
      case "interrupted":
        return "Interrupted before validation";
      case "skipped_error":
        return "Skipped";
      default:
        return "Not requested";
    }
  };

  const formatAttemptRole = (
    att: (typeof trace.attempts)[number],
  ): string => {
    const tags: string[] = [];
    if (att.attemptKind === "repair") {
      tags.push("schema repair");
    } else if (att.attemptKind === "retry") {
      tags.push("transport retry");
    } else if (att.attemptKind === "fallback" || att.isFallback) {
      tags.push("fallback");
    }
    if (att.synthetic) {
      tags.push("synthetic chaos");
    }
    return tags.length > 0 ? ` (${tags.join(", ")})` : "";
  };

  const costSummary =
    trace.costStatus === "unpriced"
      ? "Unpriced"
      : trace.costStatus === "pending"
        ? "Usage pending"
        : trace.costStatus === "confirmed_zero"
          ? "₹0.000"
          : formatInrFromMicro(trace.costMicroInr);

  return (
    <AppShell
      sectionLabel={trace.team}
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={Boolean(session?.capabilities.canViewOverview)}
    >
      <Link
        to={backTarget}
        state={{ restoreTraceId: trace.id }}
        className={styles.backLink}
      >
        <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
        <span>Activity</span>
      </Link>

      <h1 className={styles.title}>{trace.title}</h1>
      <div className={styles.metaLine}>{metaParts.join("  /  ")}</div>

      {/* On narrow/mobile screens show both verdicts together before details. */}
      <div
        className={styles.mobileVerdictSummary}
        aria-label="Gateway and outcome verdict summary"
      >
        <div className={styles.mobileVerdictCell}>
          <span className={styles.factLabel}>Gateway</span>
          <StatusMark
            tone={gatewayTone}
            size="sm"
            label={trace.gatewayStatusDetail}
          />
        </div>
        <div className={styles.mobileVerdictCell}>
          <span className={styles.factLabel}>Outcome</span>
          <StatusMark
            tone={outcomeTone}
            size="sm"
            label={trace.outcomeLabel}
          />
        </div>
      </div>

      <div className={styles.split}>
        <section
          className={styles.gatewayColumn}
          aria-labelledby="gateway-verdict-heading"
        >
          <h2 id="gateway-verdict-heading" className={styles.verdictHeading}>
            <StatusMark
              tone={gatewayTone}
              size="md"
              label={`Gateway · ${trace.gatewayStatusDetail}`}
            />
          </h2>

          {trace.attempts.length === 0 ? (
            <p className={styles.noAttemptNote}>
              No provider attempt was executed for this request.
            </p>
          ) : (
            <>
              <div className={styles.railWrap}>
                <div
                  className={styles.rail}
                  role="img"
                  aria-label={timelineAriaLabel}
                >
                  {trace.attempts.map((att, idx) => {
                    const widthPct =
                      (att.durationMs / timelineDenominator) * 100;
                    const isLast = idx === trace.attempts.length - 1;
                    const segmentClass =
                      att.outcome === "ok"
                        ? styles.railSegmentOk
                        : styles.railSegmentError;
                    return (
                      <div
                        key={att.id}
                        className={`${segmentClass} ${isLast ? styles.railSegmentLast : ""}`}
                        style={{ width: `${widthPct}%` }}
                      />
                    );
                  })}
                </div>
                <p className={styles.srOnly}>{timelineAriaLabel}</p>
              </div>

              <ul className={styles.attemptList} aria-label="Provider attempts">
                {trace.attempts.map((att) => (
                  <li key={att.id} className={styles.attemptRow}>
                    <span className={styles.attemptMain}>
                      <span>
                        {providerDisplayName(att.provider)} · {att.statusCode}
                        {formatAttemptRole(att)}
                      </span>
                      <span className={styles.attemptModel}>{att.model}</span>
                    </span>
                    <span className={styles.attemptDuration}>
                      {formatDurationMs(att.durationMs)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}

          <p className={styles.summaryFacts}>
            {trace.routingPolicy} · {tokenSummary} · {costSummary}
          </p>

          <dl className={styles.factGrid}>
            <div className={styles.factCell}>
              <dt className={styles.factLabel}>Redaction</dt>
              <dd className={styles.factValue}>{redactionSummary}</dd>
            </div>
            <div className={styles.factCell}>
              <dt className={styles.factLabel}>Cache</dt>
              <dd className={styles.factValue}>
                {formatCacheDecision(trace.cacheDecision)}
              </dd>
            </div>
            {trace.cacheSimilarity !== undefined && trace.cacheSimilarity !== null ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Cosine similarity</dt>
                <dd className={styles.factValue}>
                  {trace.cacheSimilarity.toFixed(3)}
                  {trace.cacheThreshold !== undefined && trace.cacheThreshold !== null
                    ? ` (min ${trace.cacheThreshold.toFixed(2)})`
                    : ""}
                </dd>
              </div>
            ) : null}
            {trace.cacheAgeMs !== undefined && trace.cacheAgeMs !== null ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Cache age</dt>
                <dd className={styles.factValue}>{formatDuration(trace.cacheAgeMs)}</dd>
              </div>
            ) : null}
            {trace.cacheExpiresAtIso ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Cache expires</dt>
                <dd className={styles.factValue}>{trace.cacheExpiresAtIso}</dd>
              </div>
            ) : null}
            {trace.cacheSourceRevision ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Source revision</dt>
                <dd className={styles.factValue}>{trace.cacheSourceRevision}</dd>
              </div>
            ) : null}
            {trace.cacheReason ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Cache detail</dt>
                <dd className={styles.factValue}>{trace.cacheReason}</dd>
              </div>
            ) : null}
            <div className={styles.factCell}>
              <dt className={styles.factLabel}>Finish reason</dt>
              <dd className={styles.factValue}>
                {trace.finishReason ?? (trace.errorCode ? trace.errorCode : "—")}
              </dd>
            </div>
            <div className={styles.factCell}>
              <dt className={styles.factLabel}>Route</dt>
              <dd className={styles.factValue}>
                {trace.team} / {trace.route}
              </dd>
            </div>
            {trace.limitResetAtIso ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Limit reset</dt>
                <dd className={styles.factValue}>{trace.limitResetAtIso}</dd>
              </div>
            ) : null}
            {trace.policyDecision ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Policy</dt>
                <dd className={styles.factValue}>
                  {trace.policyDecision === "blocked_topic"
                    ? `Blocked (${trace.policyCode ?? "blocked_topic_policy"})`
                    : "Allowed"}
                </dd>
              </div>
            ) : null}
            {trace.schemaValidationStatus &&
            trace.schemaValidationStatus !== "not_requested" ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Schema validation</dt>
                <dd className={styles.factValue}>
                  {formatSchemaStatus(trace.schemaValidationStatus)}
                </dd>
              </div>
            ) : null}
            {trace.repairAttempted ? (
              <div className={styles.factCell}>
                <dt className={styles.factLabel}>Repair attempt</dt>
                <dd className={styles.factValue}>
                  {trace.repairDurationMs !== null &&
                  trace.repairDurationMs !== undefined
                    ? formatDurationMs(trace.repairDurationMs)
                    : "—"}
                  {" · "}
                  {trace.repairCostMicroInr !== null &&
                  trace.repairCostMicroInr !== undefined
                    ? formatInrFromMicro(trace.repairCostMicroInr)
                    : "Usage pending"}
                </dd>
              </div>
            ) : null}
          </dl>

          <details className={styles.details}>
            <summary className={styles.detailsSummary}>
              <ChevronRight
                size={16}
                strokeWidth={1.75}
                className={styles.disclosureChevron}
                aria-hidden="true"
              />
              <span>Routing and privacy</span>
            </summary>
            {trace.routingReason ? (
              <p className={styles.detailsBody}>{trace.routingReason}</p>
            ) : null}
            <p className={styles.detailsBody}>
              {trace.routingPrivacySummary}
            </p>
          </details>
        </section>

        <section
          className={styles.outcomePaper}
          aria-labelledby="outcome-verdict-heading"
        >
          <h2 id="outcome-verdict-heading" className={styles.verdictHeading}>
            <StatusMark
              tone={outcomeTone}
              size="md"
              label={trace.outcomeHeadline}
            />
          </h2>

          {trace.toolEvidence ? (
            <>
              <code className={styles.toolCode}>
                {trace.toolEvidence.toolName} →{" "}
                {trace.toolEvidence.rawResultValue}
              </code>
              <p className={styles.evidenceText}>
                {trace.toolEvidence.summary}
              </p>
              {trace.toolEvidence.claimedQuote ? (
                <blockquote
                  className={`${styles.quoteBlock} ${
                    trace.outcomeVerdict === "verified"
                      ? styles.quoteBlockVerified
                      : ""
                  }`}
                >
                  {trace.toolEvidence.claimedQuote}
                </blockquote>
              ) : null}
              <p className={styles.ledgerStatus}>
                {trace.toolEvidence.ledgerStatus}
              </p>
            </>
          ) : (
            <>
              <p className={styles.evidenceText}>{trace.outcomeSummary}</p>
              <p className={styles.ledgerStatus}>
                {trace.schemaValidationStatus === "valid" ||
                trace.schemaValidationStatus === "invalid_repaired"
                  ? "JSON schema validation passed, but a valid schema alone does not prove business correctness without an application assertion or tool receipt."
                  : trace.gatewayStatus === "delivered"
                    ? "Gateway transport succeeded, but no downstream tool receipt or automated assertion verifies business correctness for this request."
                    : "No downstream business outcome assertion is attached to this failed or interrupted request."}
              </p>
            </>
          )}
        </section>
      </div>

      <footer className={styles.footer}>
        <span>
          {trace.isSyntheticFixture
            ? "Synthetic sample fixture for offline inspection."
            : "Sanitized gateway trace · Metadata only."}
        </span>
        <Link
          to={backTarget}
          state={{ restoreTraceId: trace.id }}
          className={styles.backLink}
        >
          Back to activity
        </Link>
      </footer>
    </AppShell>
  );
}
