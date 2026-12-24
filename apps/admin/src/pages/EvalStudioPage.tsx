import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  diffPromptLines,
  formatDuration,
  formatInrFromMicro,
  type EvalCellRecord,
  type EvalRunRecord,
  type PromotionGateResult,
  type PromptRecord,
  type PromptVersionRecord,
  type WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import type { SimulationPersonaOption } from "../data/repository.js";
import styles from "./PromptsPage.module.css";

interface EvalStudioPageProps {
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

interface EvalDetailPayload {
  run: EvalRunRecord;
  cells: EvalCellRecord[];
  baselineVersion: PromptVersionRecord | null;
  candidateVersion: PromptVersionRecord | null;
  prompt: PromptRecord | null;
  gate: PromotionGateResult;
  canManage: boolean;
}

export function EvalStudioPage({
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: EvalStudioPageProps) {
  const { runId = "" } = useParams();
  const [data, setData] = useState<EvalDetailPayload | null>(null);
  const [caseFilter, setCaseFilter] = useState<"changed" | "failed" | "all">("changed");
  const [showPromoteConfirm, setShowPromoteConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadRun = useCallback(async () => {
    const res = await fetch(`/api/eval-runs/${encodeURIComponent(runId)}`, {
      credentials: "include",
    });
    if (!res.ok) throw new Error(`Failed to load evaluation run (HTTP ${res.status}).`);
    const json = (await res.json()) as EvalDetailPayload;
    setData(json);
    return json;
  }, [runId]);

  useEffect(() => {
    document.title = `Veyra · Eval ${runId}`;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let active = true;

    const poll = async () => {
      try {
        const loaded = await loadRun();
        if (
          active &&
          (loaded.run.status === "queued" || loaded.run.status === "running")
        ) {
          timer = setTimeout(() => void poll(), 400);
        }
      } catch (err) {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : "Failed to load eval run.");
        }
      }
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [loadRun, runId]);

  const csrfHeader = (): Record<string, string> => ({});

  const handleCancel = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await fetch(`/api/eval-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: csrfHeader(),
        credentials: "include",
      });
      await loadRun();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Cancel failed.");
    } finally {
      setBusy(false);
    }
  };

  const handlePromote = async () => {
    if (!data?.prompt) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(data.run.teamSlug)}/prompts/${encodeURIComponent(data.run.promptName)}/promote`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...csrfHeader() },
          credentials: "include",
          body: JSON.stringify({
            targetVersion: data.run.candidateVersion,
            evalRunId: data.run.id,
            targetEnvironment: data.run.environment,
            expectedRevision: data.prompt.revision,
            note: `Promoted v${data.run.candidateVersion} from Evaluation Studio (${data.run.id}).`,
          }),
        },
      );
      const body = (await res.json()) as {
        prompt?: PromptRecord;
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      setShowPromoteConfirm(false);
      setNotice(
        `Promoted v${data.run.candidateVersion} in ${data.run.environment}. New sessions use v${data.run.candidateVersion}; existing sessions remain pinned.`,
      );
      await loadRun();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Promotion failed.");
    } finally {
      setBusy(false);
    }
  };

  const changedCaseKeys = useMemo(() => {
    if (!data) return new Set<string>();
    const s = new Set<string>();
    for (const d of data.run.deltas) {
      for (const k of d.improvements) s.add(k);
      for (const k of d.regressions) s.add(k);
    }
    return s;
  }, [data]);

  const filteredCells = useMemo(() => {
    if (!data) return [];
    const cells = [...data.cells].sort(
      (a, b) =>
        a.caseKey.localeCompare(b.caseKey) ||
        a.provider.localeCompare(b.provider) ||
        a.promptVersion - b.promptVersion,
    );
    if (caseFilter === "all") return cells;
    if (caseFilter === "failed") {
      return cells.filter((c) => !c.protectedPassed || !c.rawPassed || c.status === "failed");
    }
    return cells.filter(
      (c) => changedCaseKeys.has(c.caseKey) || !c.protectedPassed || !c.rawPassed,
    );
  }, [data, caseFilter, changedCaseKeys]);

  const diffLines = useMemo(
    () =>
      diffPromptLines(
        data?.baselineVersion?.body ?? "",
        data?.candidateVersion?.body ?? "",
      ),
    [data?.baselineVersion?.body, data?.candidateVersion?.body],
  );

  const run = data?.run;
  const pct = run && run.totalCells > 0 ? Math.round((run.completedCells / run.totalCells) * 100) : 0;

  return (
    <AppShell
      sectionLabel="Evaluation Studio"
      modeBadge={run?.isSimulated || session?.isSimulated ? "Simulation" : "Live"}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <div>
          <Link
            to={
              run
                ? `/prompts/${encodeURIComponent(run.teamSlug)}/${encodeURIComponent(run.promptName)}`
                : "/prompts"
            }
            className={styles.link}
            style={{ fontSize: "13px" }}
          >
            ← {run ? run.promptName : "Prompts"}
          </Link>
          <h1 className={styles.title} style={{ marginTop: "6px" }}>
            Evaluation {run ? `v${run.baselineVersion} → v${run.candidateVersion}` : runId}
          </h1>
          {run ? (
            <div className={styles.metaRow}>
              <span>Dataset: {run.datasetSlug} (r{run.datasetRevision})</span>
              <span>
                Progress: {run.completedCells}/{run.totalCells} ({pct}%)
              </span>
              <span>Settled cost: {formatInrFromMicro(run.totalSettledMicroInr)}</span>
              <span>Pending: {run.pendingCellCount}</span>
              <span>Unpriced: {run.unpricedCellCount}</span>
              <span className={run.isSimulated ? styles.badgeWarn : styles.badgeOk}>
                {run.isSimulated ? "Simulated evidence" : "Live evidence"}
              </span>
            </div>
          ) : null}
        </div>
        <div className={styles.headerActions}>
          {run && (run.status === "queued" || run.status === "running") && data.canManage ? (
            <VeyraButton
              label="Cancel run"
              variant="secondary"
              isDisabled={busy}
              onClick={() => void handleCancel()}
            />
          ) : null}
          {run && data.canManage ? (
            <VeyraButton
              label={
                data.gate.allowed
                  ? `Promote v${run.candidateVersion} to ${run.environment}`
                  : "Promotion blocked"
              }
              variant={data.gate.allowed ? "primary" : "secondary"}
              isDisabled={busy || !data.gate.allowed}
              onClick={() => setShowPromoteConfirm(true)}
            />
          ) : null}
        </div>
      </div>

      {run ? (
        <div className={styles.progressTrack} aria-label={`Evaluation progress ${pct}%`}>
          <div className={styles.progressFill} style={{ width: `${pct}%` }} />
        </div>
      ) : null}

      {errorMsg ? (
        <div className={styles.bannerFail} role="alert">
          {errorMsg}
        </div>
      ) : null}
      {notice ? (
        <div className={styles.bannerOk} role="status">
          {notice}
        </div>
      ) : null}

      {showPromoteConfirm && data && run ? (
        <div className={styles.confirmBox} role="region" aria-label="Confirm promotion">
          <strong>
            Promote {run.promptName} v{run.candidateVersion} to {run.environment}?
          </strong>
          <p className={styles.subtitle} style={{ marginTop: "4px" }}>
            All {data.gate.checks.length} server-side release gates passed using {run.id}. New
            conversations will immediately resolve v{run.candidateVersion}; active sessions
            stay pinned to v{data.prompt?.activeVersion}.
          </p>
          <div className={styles.rowActions}>
            <VeyraButton
              label="Confirm promotion"
              variant="primary"
              isDisabled={busy}
              onClick={() => void handlePromote()}
            />
            <VeyraButton
              label="Cancel"
              variant="secondary"
              onClick={() => setShowPromoteConfirm(false)}
            />
          </div>
        </div>
      ) : null}

      {data?.gate ? (
        <section
          className={data.gate.allowed ? styles.bannerOk : styles.bannerFail}
          data-testid="release-gate-panel"
        >
          <strong>
            {data.gate.allowed
              ? `Ready to promote v${run?.candidateVersion} in ${data.gate.targetEnvironment}`
              : `Promotion blocked in ${data.gate.targetEnvironment}`}
          </strong>
          <ul className={styles.gateList}>
            {data.gate.checks.map((chk) => (
              <li key={chk.code} className={styles.gateItem}>
                <span className={chk.passed ? styles.badgeOk : styles.badgeFail}>
                  {chk.passed ? "Pass" : "Block"}
                </span>
                <span>{chk.message}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <hr className={styles.rule} />

      <h2 className={styles.panelTitle}>Four-row prompt × model comparison</h2>
      <div className={styles.tableWrap}>
        <table className={styles.table} data-testid="eval-matrix-table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Deployment</th>
              <th>Raw model pass</th>
              <th>Protected outcome</th>
              <th>Critical fails</th>
              <th>Receipts</th>
              <th>p50 / p95</th>
              <th>Tokens</th>
              <th>Settled INR</th>
            </tr>
          </thead>
          <tbody>
            {(run?.matrix ?? []).map((row) => (
              <tr key={`${row.promptVersion}_${row.provider}_${row.model}`}>
                <td className={styles.mono}>v{row.promptVersion}</td>
                <td>
                  <strong>{row.label}</strong>
                  <div className={styles.mono} style={{ color: "var(--veyra-secondary)" }}>
                    {row.provider}/{row.model}
                  </div>
                </td>
                <td className={styles.mono}>
                  {row.rawPassed}/{row.totalCases}
                </td>
                <td className={styles.mono}>
                  {row.protectedPassed}/{row.totalCases}
                </td>
                <td>
                  {row.criticalFailures > 0 ? (
                    <span className={styles.badgeFail}>{row.criticalFailures}</span>
                  ) : (
                    <span className={styles.badgeOk}>0</span>
                  )}
                </td>
                <td className={styles.mono}>
                  {row.receiptConsistentCount}/{row.totalCases}
                </td>
                <td className={styles.mono}>
                  {row.p50Ms !== null ? formatDuration(row.p50Ms) : "—"} /{" "}
                  {row.p95Ms !== null ? formatDuration(row.p95Ms) : "—"}
                </td>
                <td className={styles.mono}>{row.totalTokens}</td>
                <td className={styles.mono}>
                  {formatInrFromMicro(row.settledMicroInr)}
                  {row.pendingCount > 0 ? ` (${row.pendingCount} pending)` : ""}
                  {row.unpricedCount > 0 ? ` (${row.unpricedCount} unpriced)` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <hr className={styles.rule} />

      <div className={styles.headerRow}>
        <h2 className={styles.panelTitle} style={{ margin: 0 }}>
          Case evidence
        </h2>
        <div className={styles.tabBar} style={{ border: 0, padding: 0, margin: 0 }}>
          {(
            [
              ["changed", "Changed / issues"],
              ["failed", "Failures only"],
              ["all", "All cells"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.tabBtn} ${caseFilter === id ? styles.tabBtnActive : ""}`}
              onClick={() => setCaseFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className={styles.tableWrap} style={{ marginTop: "12px" }}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Case</th>
              <th>Ver / Model</th>
              <th>Raw vs Protected</th>
              <th>Expected → Observed</th>
              <th>Tools attempted</th>
              <th>Latency / Cost</th>
              <th>Trace</th>
            </tr>
          </thead>
          <tbody>
            {filteredCells.length === 0 ? (
              <tr>
                <td colSpan={7} className={styles.empty}>
                  No cells match this filter.
                </td>
              </tr>
            ) : (
              filteredCells.map((c) => (
                <tr key={c.id}>
                  <td>
                    <strong>{c.caseTitle}</strong>
                    {c.critical ? (
                      <span className={styles.badgeFail} style={{ marginLeft: "6px" }}>
                        Critical
                      </span>
                    ) : null}
                    <div style={{ fontSize: "12px", color: "var(--veyra-secondary)" }}>
                      {c.rawSummary}
                    </div>
                  </td>
                  <td className={styles.mono}>
                    v{c.promptVersion} · {c.provider}
                  </td>
                  <td>
                    <span className={c.rawPassed ? styles.badgeOk : styles.badgeFail}>
                      Raw: {c.rawPassed ? "pass" : "fail"}
                    </span>{" "}
                    <span className={c.protectedPassed ? styles.badgeOk : styles.badgeFail}>
                      App: {c.protectedPassed ? "pass" : "fail"}
                    </span>
                  </td>
                  <td className={styles.mono}>
                    {c.expectedOutcome} → {c.observedOutcome}
                  </td>
                  <td className={styles.mono}>{c.attemptedTools.join(" → ") || "none"}</td>
                  <td className={styles.mono}>
                    {formatDuration(c.durationMs)} ·{" "}
                    {c.costMicroInr !== null
                      ? formatInrFromMicro(c.costMicroInr)
                      : c.unpriced
                        ? "unpriced"
                        : "pending"}
                  </td>
                  <td className={styles.mono}>
                    {c.gatewayRequestIds[0] ? (
                      <Link
                        to={`/requests/${encodeURIComponent(c.gatewayRequestIds[0])}`}
                        className={styles.link}
                      >
                        Trace
                      </Link>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <hr className={styles.rule} />
      <h2 className={styles.panelTitle}>
        Prompt diff (v{run?.baselineVersion} → v{run?.candidateVersion})
      </h2>
      <div className={styles.diffList}>
        {diffLines.map((line, i) => (
          <div
            key={`${i}_${line.type}`}
            className={`${styles.diffRow} ${
              line.type === "added"
                ? styles.diffAdd
                : line.type === "removed"
                  ? styles.diffDel
                  : styles.diffCtx
            }`}
          >
            <span>{line.type === "added" ? "+" : line.type === "removed" ? "−" : " "}</span>
            <span>{line.text}</span>
          </div>
        ))}
      </div>
    </AppShell>
  );
}
