import { useState } from "react";
import { Link } from "react-router-dom";
import {
  formatDuration,
  formatInrFromMicro,
  providerDisplayName,
  type ChaosExperimentResponse,
  type ChaosScenarioId,
  type RouteDeploymentConfig,
  type RoutePreviewProfile,
  type RoutingPolicyId,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import type { ActivityRepository } from "../data/repository.js";
import styles from "./RouteStudioPage.module.css";

const SCENARIOS: ReadonlyArray<{ id: ChaosScenarioId; label: string; help: string }> = [
  {
    id: "primary_unavailable",
    label: "Primary unavailable (chaos hook)",
    help: "Skips the winning provider using X-Tomato-Chaos without poisoning shared health.",
  },
  {
    id: "upstream_429",
    label: "Upstream 429 rate limited",
    help: "Loopback primary returns HTTP 429 with Retry-After.",
  },
  {
    id: "timeout_before_first_event",
    label: "Timeout before first event",
    help: "Loopback primary stalls past the sandbox first-event deadline.",
  },
  {
    id: "stream_interrupted_after_content",
    label: "Interruption after streaming begins",
    help: "Loopback SSE drops after content starts — must stay interrupted with no splice.",
  },
  {
    id: "all_unavailable",
    label: "All providers unavailable",
    help: "Both loopback providers return HTTP 503.",
  },
];

interface ChaosPlaygroundPanelProps {
  repository: ActivityRepository;
  teamSlug: string;
  routeKey: string;
  draftPolicy: RoutingPolicyId;
  draftDeployments: readonly RouteDeploymentConfig[];
  profile: RoutePreviewProfile;
  enabled: boolean;
}

export function ChaosPlaygroundPanel({
  repository,
  teamSlug,
  routeKey,
  draftPolicy,
  draftDeployments,
  profile,
  enabled,
}: ChaosPlaygroundPanelProps) {
  const [scenario, setScenario] = useState<ChaosScenarioId>("primary_unavailable");
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<ChaosExperimentResponse | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  if (!enabled || !repository.runChaosExperiment) {
    return (
      <section className={styles.stateBox}>
        <h2 className={styles.stateTitle}>Chaos sandbox unavailable</h2>
        <p className={styles.stateBody}>
          Fault-injection experiments are disabled outside configured local simulation.
          Production traffic, provider health, and team budgets cannot be fault-injected.
        </p>
      </section>
    );
  }

  const runExperiment = async () => {
    if (!repository.runChaosExperiment) return;
    setRunning(true);
    setErrorMsg(null);
    setStatusNote(null);
    try {
      const res = await repository.runChaosExperiment(teamSlug, routeKey, {
        scenario,
        policy: draftPolicy,
        deployments: draftDeployments,
        profile,
      });
      setResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Chaos experiment failed.");
    } finally {
      setRunning(false);
    }
  };

  const resetSession = async () => {
    if (!repository.resetChaosSession) return;
    setErrorMsg(null);
    try {
      const res = await repository.resetChaosSession(teamSlug, routeKey);
      setResult(null);
      setStatusNote(`Sandbox session reset (${res.clearedTraces} temporary traces cleared).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Reset failed.");
    }
  };

  return (
    <section className={styles.chaosSurface} aria-labelledby="chaos-heading">
      <span className={styles.chaosBadge}>Isolated simulation sandbox · No production impact</span>
      <h2 id="chaos-heading" className={styles.panelTitle} style={{ marginTop: "10px" }}>
        Test failure against current draft
      </h2>
      <p className={styles.panelSub}>
        Compare your draft with a provider outage. No live traffic or charges.
      </p>
      <details style={{ marginTop: "8px", fontSize: "13px", color: "var(--veyra-secondary)" }}>
        <summary style={{ cursor: "pointer", minHeight: "32px" }}>Isolation details</summary>
        <p style={{ margin: "4px 0 0", lineHeight: "19px" }}>
          Executes a real baseline request and a fault-injected request through the Veyra
          gateway against private loopback synthetic upstreams. Uses isolated credentials,
          breaker state, limits, mock ledger, and trace scope. No save required.
        </p>
      </details>

      <div className={styles.fieldRow}>
        <label className={styles.label}>
          Failure scenario
          <select
            className={styles.select}
            value={scenario}
            onChange={(e) => setScenario(e.target.value as ChaosScenarioId)}
            aria-label="Failure scenario"
          >
            {SCENARIOS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className={styles.panelSub}>
        {SCENARIOS.find((s) => s.id === scenario)?.help}
      </p>

      <div className={styles.btnRow}>
        <VeyraButton
          label={running ? "Running comparison…" : "Run comparison"}
          variant="primary"
          isDisabled={running}
          onClick={() => void runExperiment()}
        />
        <VeyraButton
          label="Reset session"
          variant="secondary"
          isDisabled={running}
          onClick={() => void resetSession()}
        />
      </div>

      {errorMsg ? (
        <div className={styles.errorBanner} role="alert">
          <span>{errorMsg}</span>
        </div>
      ) : null}
      {statusNote ? <p className={styles.panelSub} role="status">{statusNote}</p> : null}

      {result ? (
        <div style={{ marginTop: "20px" }} data-testid="chaos-result">
          <h3 className={styles.chaosHeadline}>{result.headline}</h3>
          <p className={styles.panelSub}>{result.comparisonNote}</p>

          <div className={styles.tablePaper}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Provider sequence</th>
                  <th scope="col" className={styles.numCol}>TTFT</th>
                  <th scope="col" className={styles.numCol}>Total</th>
                  <th scope="col" className={styles.numCol}>Attempts</th>
                  <th scope="col">Tool</th>
                  <th scope="col" className={styles.numCol}>Sim cost</th>
                  <th scope="col">Trace</th>
                </tr>
              </thead>
              <tbody>
                {[result.baseline, result.faultInjected].map((side) => (
                  <tr key={side.runLabel}>
                    <td><strong>{side.runLabel}</strong></td>
                    <td className={styles.mono}>
                      {side.outcome}
                      {side.statusCode !== null ? ` (${side.statusCode})` : ""}
                    </td>
                    <td className={`${styles.mono} ${styles.wrapCell}`}>
                      {side.providerSequence.length > 0
                        ? side.providerSequence.join(" → ")
                        : "—"}
                    </td>
                    <td className={styles.numCol}>
                      {side.firstEventMs !== null ? formatDuration(side.firstEventMs) : "—"}
                    </td>
                    <td className={styles.numCol}>{formatDuration(side.totalDurationMs)}</td>
                    <td className={styles.numCol}>{side.attemptCount}</td>
                    <td>{side.toolCallObserved ? "Observed" : "None"}</td>
                    <td className={styles.numCol}>
                      {side.simulatedCostMicroInr !== null
                        ? formatInrFromMicro(side.simulatedCostMicroInr)
                        : "Pending"}
                    </td>
                    <td>
                      {side.traceId ? (
                        <Link
                          to={`/requests/${encodeURIComponent(side.traceId)}?sandbox=1`}
                          className={styles.routeLink}
                        >
                          Trace
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4 className={styles.panelTitle} style={{ marginTop: "20px", fontSize: "15px" }}>
            Ordered fault-injected events
          </h4>
          <ol className={styles.eventList}>
            {result.faultInjected.events.length === 0 ? (
              <li className={styles.eventItem}>No upstream attempts recorded.</li>
            ) : (
              result.faultInjected.events.map((ev) => (
                <li key={`${ev.ordinal}-${ev.provider ?? "none"}`} className={styles.eventItem}>
                  <span
                    style={{
                      display: "inline-block",
                      marginRight: "8px",
                      padding: "1px 6px",
                      fontSize: "11px",
                      fontWeight: 600,
                      fontFamily: "var(--veyra-font-mono)",
                      borderRadius: "3px",
                      border: ev.synthetic
                        ? "1px dashed var(--veyra-secondary)"
                        : ev.kind === "error" || ev.kind === "interrupted"
                          ? "1px solid var(--veyra-failure)"
                          : "1px solid var(--veyra-success)",
                      color: ev.synthetic
                        ? "var(--veyra-secondary)"
                        : ev.kind === "error" || ev.kind === "interrupted"
                          ? "var(--veyra-failure)"
                          : "var(--veyra-success)",
                    }}
                  >
                    {ev.synthetic
                      ? "Skipped (injected)"
                      : ev.kind === "error" || ev.kind === "interrupted"
                        ? "Observed failure"
                        : ev.kind === "fallback"
                          ? "Fallback ok"
                          : "Completed"}
                  </span>
                  <strong>{ev.provider ? providerDisplayName(ev.provider) : "Gateway"}</strong>
                  {" "}
                  <span className={styles.mono} style={{ color: "var(--veyra-secondary)" }}>
                    (#{ev.ordinal}
                    {ev.model ? ` · ${ev.model}` : ""} · {formatDuration(ev.durationMs)})
                  </span>
                  {" — "}
                  <span>{ev.detail}</span>
                </li>
              ))
            )}
          </ol>
          <p className={styles.panelSub}>
            Remaining isolated runs in this session: {result.remainingRunsInSession}
          </p>
        </div>
      ) : null}
    </section>
  );
}
