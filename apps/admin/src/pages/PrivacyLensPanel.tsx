import { useState, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  formatInteger,
  type RedactionDemoResponse,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import type { ActivityRepository } from "../data/repository.js";
import styles from "./RouteStudioPage.module.css";

interface PrivacyLensPanelProps {
  repository: ActivityRepository;
  teamSlug: string;
  routeKey: string;
  fromIso: string;
  toIso: string;
}

export function PrivacyLensPanel({
  repository,
  teamSlug,
  routeKey,
  fromIso,
  toIso,
}: PrivacyLensPanelProps) {
  const queryClient = useQueryClient();
  const [selectedSampleId, setSelectedSampleId] = useState("order-contact");
  const [demoResult, setDemoResult] = useState<RedactionDemoResponse | null>(null);
  const [demoError, setDemoError] = useState<string | null>(null);

  const [topicsDraft, setTopicsDraft] = useState<string | null>(null);
  const [showTopicReview, setShowTopicReview] = useState(false);
  const [topicsMsg, setTopicsMsg] = useState<string | null>(null);
  const [topicsError, setTopicsError] = useState<string | null>(null);
  const [savingTopics, setSavingTopics] = useState(false);

  const privacyQuery = useQuery({
    queryKey: ["privacy-lens", teamSlug, routeKey, fromIso, toIso],
    enabled: repository.getPrivacyLens !== undefined,
    queryFn: ({ signal }) => {
      if (!repository.getPrivacyLens) {
        throw new Error("Privacy lens API is not configured.");
      }
      return repository.getPrivacyLens(teamSlug, routeKey, {
        from: fromIso,
        to: toIso,
        signal,
      });
    },
    retry: false,
  });

  const samplesQuery = useQuery({
    queryKey: ["redaction-demo-samples"],
    enabled: repository.getRedactionDemoSamples !== undefined,
    queryFn: ({ signal }) => {
      if (!repository.getRedactionDemoSamples) {
        throw new Error("Redaction demo API is not configured.");
      }
      return repository.getRedactionDemoSamples(signal);
    },
    retry: false,
  });

  const data = privacyQuery.data ?? null;
  const activeTopicsText = topicsDraft ?? (data?.blockedTopics.join("\n") ?? "");

  const runDemo = async () => {
    if (!repository.runRedactionDemo) return;
    setDemoError(null);
    try {
      const res = await repository.runRedactionDemo(selectedSampleId);
      setDemoResult(res);
    } catch (err) {
      setDemoError(err instanceof Error ? err.message : "Could not run redaction demo.");
    }
  };

  const handleSaveTopics = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!repository.updateBlockedTopics || !data) return;
    setSavingTopics(true);
    setTopicsError(null);
    setTopicsMsg(null);
    try {
      const lines = activeTopicsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const res = await repository.updateBlockedTopics(teamSlug, {
        expectedVersion: data.blockedTopicsVersion,
        blockedTopics: lines,
      });
      setTopicsDraft(null);
      setShowTopicReview(false);
      setTopicsMsg(`Saved team-wide blocked topics v${res.blockedTopicsVersion}.`);
      await queryClient.invalidateQueries({ queryKey: ["privacy-lens", teamSlug, routeKey] });
      await queryClient.invalidateQueries({ queryKey: ["route-detail", teamSlug, routeKey] });
    } catch (err) {
      // Preserve draft text on 409 conflict or error!
      setTopicsError(err instanceof Error ? err.message : "Could not update blocked topics.");
    } finally {
      setSavingTopics(false);
    }
  };

  const activityBase = (outcome: string) => {
    const sp = new URLSearchParams({
      team: teamSlug,
      routeKey,
      from: fromIso,
      to: toIso,
      outcome,
      returnTo: `/routes/${encodeURIComponent(teamSlug)}/${encodeURIComponent(routeKey)}?tab=privacy`,
    });
    return `/activity?${sp.toString()}`;
  };

  if (privacyQuery.isLoading) {
    return <p className={styles.muted}>Loading privacy metrics…</p>;
  }
  if (privacyQuery.isError || !data) {
    return (
      <div className={styles.errorBanner} role="alert">
        <span>
          {privacyQuery.error instanceof Error
            ? privacyQuery.error.message
            : "Could not load privacy lens."}
        </span>
      </div>
    );
  }

  return (
    <div>
      <section className={styles.panel} aria-labelledby="privacy-metrics-heading">
        <h2 id="privacy-metrics-heading" className={styles.panelTitle}>
          Privacy & guardrails · {data.routeKey}
        </h2>
        <p className={styles.panelSub}>
          {data.intervalLabelIst} · {formatInteger(data.totalRequests)} requests observed on this route.
        </p>

        {data.hasCoverageGap && data.coverageNote ? (
          <div className={styles.noteBox} role="status">
            <strong>Incomplete guardrail coverage:</strong> {data.coverageNote}
          </div>
        ) : null}

        <div className={styles.metricGrid}>
          <div className={styles.metricItem}>
            <span className={styles.metricLabel}>Masked fields (total)</span>
            <span className={styles.metricVal}>{formatInteger(data.totalMaskedFields)}</span>
          </div>
          <div className={styles.metricItem}>
            <span className={styles.metricLabel}>Blocked requests</span>
            <span className={styles.metricVal}>
              {data.blockedRequests > 0 ? (
                <Link to={activityBase("blocked_topic")} className={styles.routeLink}>
                  {formatInteger(data.blockedRequests)}/{formatInteger(data.totalRequests)}
                </Link>
              ) : (
                `0/${formatInteger(data.totalRequests)}`
              )}
            </span>
          </div>
          <div className={styles.metricItem}>
            <span className={styles.metricLabel}>Schema valid (1st pass)</span>
            <span className={styles.metricVal}>
              {data.schemaRequestedCount > 0
                ? `${formatInteger(data.schemaValidFirstPass)}/${formatInteger(data.schemaRequestedCount)}`
                : "—"}
            </span>
          </div>
          <div className={styles.metricItem}>
            <span className={styles.metricLabel}>Schema repaired</span>
            <span className={styles.metricVal}>
              {data.schemaRepairedCount > 0 ? (
                <Link to={activityBase("schema_repaired")} className={styles.routeLink}>
                  {formatInteger(data.schemaRepairedCount)}/{formatInteger(data.schemaRequestedCount)}
                </Link>
              ) : data.schemaRequestedCount > 0 ? (
                `0/${formatInteger(data.schemaRequestedCount)}`
              ) : (
                "—"
              )}
            </span>
          </div>
          <div className={styles.metricItem}>
            <span className={styles.metricLabel}>Schema failed</span>
            <span className={styles.metricVal}>
              {data.schemaFailedCount > 0 ? (
                <Link to={activityBase("schema_failed")} className={styles.routeLink}>
                  {formatInteger(data.schemaFailedCount)}/{formatInteger(data.schemaRequestedCount)}
                </Link>
              ) : data.schemaRequestedCount > 0 ? (
                `0/${formatInteger(data.schemaRequestedCount)}`
              ) : (
                "—"
              )}
            </span>
          </div>
          <div className={styles.metricItem}>
            <span className={styles.metricLabel}>Legacy metadata unknown</span>
            <span className={styles.metricVal}>
              {formatInteger(data.legacyUnknownMetadataCount)}
            </span>
          </div>
        </div>

        <p className={styles.panelSub}>{data.maskedFieldsDisclaimer}</p>

        <div className={styles.tablePaper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Redaction category</th>
                <th scope="col" className={styles.numCol}>Masked field count</th>
              </tr>
            </thead>
            <tbody>
              {data.maskedFieldCounts.map((c) => (
                <tr key={c.category}>
                  <td>{c.label}</td>
                  <td className={styles.numCol}>{formatInteger(c.maskedFieldCount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className={styles.panel} aria-labelledby="redaction-demo-heading">
        <h2 id="redaction-demo-heading" className={styles.panelTitle}>
          Synthetic redaction demonstration
        </h2>
        <p className={styles.panelSub}>
          Runs built-in synthetic examples only through the live gateway{" "}
          <code>redactPayload()</code> implementation. Production originals are never
          retained or reconstructed.
        </p>

        <div className={styles.fieldRow}>
          <label className={styles.label}>
            Built-in synthetic example
            <select
              className={styles.select}
              value={selectedSampleId}
              onChange={(e) => setSelectedSampleId(e.target.value)}
            >
              {(samplesQuery.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className={styles.btnRow}>
          <VeyraButton
            label="Run redaction demo"
            variant="secondary"
            onClick={() => void runDemo()}
          />
        </div>
        {demoError ? (
          <div className={styles.errorBanner} role="alert">
            <span>{demoError}</span>
          </div>
        ) : null}
        {demoResult ? (
          <div className={styles.demoBox} data-testid="redaction-demo-result">
            <div>
              <div className={styles.metricLabel} style={{ marginBottom: "4px" }}>
                Before (synthetic input)
              </div>
              <div className={styles.demoPane}>{demoResult.beforeText}</div>
            </div>
            <div>
              <div className={styles.metricLabel} style={{ marginBottom: "4px" }}>
                After ({demoResult.totalRedacted} masked)
              </div>
              <div className={styles.demoPane}>{demoResult.afterText}</div>
            </div>
          </div>
        ) : null}
      </section>

      <section className={styles.panel} aria-labelledby="blocked-topics-heading">
        <h2 id="blocked-topics-heading" className={styles.panelTitle}>
          Team-wide blocked topics (v{data.blockedTopicsVersion})
        </h2>
        <div className={styles.noteBox}>
          <strong>Scope:</strong> {data.blockedTopicsScopeNote}
          <br />
          <span>{data.literalTopicLimitation}</span>
        </div>

        <form onSubmit={(e) => void handleSaveTopics(e)} style={{ marginTop: "16px" }}>
          <label className={styles.label}>
            Literal blocked phrases (one per line)
            <textarea
              className={styles.textarea}
              rows={4}
              value={activeTopicsText}
              disabled={!data.canEditBlockedTopics}
              onChange={(e) => setTopicsDraft(e.target.value)}
              placeholder="No blocked topics configured"
            />
          </label>

          {topicsError ? (
            <div className={styles.errorBanner} role="alert">
              <span>{topicsError}</span>
            </div>
          ) : null}
          {topicsMsg ? (
            <div className={styles.successBanner} role="status">
              {topicsMsg}
            </div>
          ) : null}

          {data.canEditBlockedTopics ? (
            showTopicReview ? (
              <div className={styles.diffPanel}>
                <p className={styles.evidenceLine}>
                  Confirm saving team-wide blocked topics for <strong>{data.teamName}</strong>{" "}
                  (applies across <strong>all routes</strong> on this team, version v{data.blockedTopicsVersion} → v{data.blockedTopicsVersion + 1}).
                </p>
                <div className={styles.btnRow}>
                  <button
                    type="submit"
                    disabled={savingTopics}
                    style={{
                      padding: "10px 16px",
                      background: "var(--veyra-accent)",
                      color: "#fff",
                      border: "1px solid var(--veyra-accent)",
                      borderRadius: "var(--veyra-radius)",
                      fontWeight: 600,
                      cursor: "pointer",
                      minHeight: "40px",
                    }}
                  >
                    {savingTopics ? "Saving…" : "Confirm team-wide update"}
                  </button>
                  <VeyraButton
                    label="Cancel"
                    variant="secondary"
                    onClick={() => setShowTopicReview(false)}
                  />
                </div>
              </div>
            ) : (
              <div className={styles.btnRow}>
                <VeyraButton
                  label="Review team-wide change"
                  variant="secondary"
                  isDisabled={topicsDraft === null}
                  onClick={() => setShowTopicReview(true)}
                />
              </div>
            )
          ) : (
            <p className={styles.panelSub}>
              Read-only: only team owners or platform operators may edit blocked topics.
            </p>
          )}
        </form>
      </section>
    </div>
  );
}
