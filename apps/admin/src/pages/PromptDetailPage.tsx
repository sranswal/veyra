import { useCallback, useEffect, useMemo, useState, type SyntheticEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  diffPromptLines,
  formatInrFromMicro,
  renderPromptTemplate,
  type BusinessOutcomeStatus,
  type EvalDatasetRecord,
  type EvalDatasetRevisionRecord,
  type EvalModelTarget,
  type EvalRunRecord,
  type PromptRecord,
  type PromptReleaseAuditRecord,
  type PromptVersionRecord,
  type WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import type { SimulationPersonaOption } from "../data/repository.js";
import styles from "./PromptsPage.module.css";

interface PromptDetailPageProps {
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

interface DetailPayload {
  prompt: PromptRecord;
  versions: PromptVersionRecord[];
  audit: PromptReleaseAuditRecord[];
  runs: EvalRunRecord[];
  datasets: EvalDatasetRecord[];
  canManage: boolean;
  evalModels: EvalModelTarget[];
  isSimulated: boolean;
}

type TabId = "editor" | "datasets" | "evals" | "audit";

export function PromptDetailPage({
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: PromptDetailPageProps) {
  const { team = "", name = "" } = useParams();
  const navigate = useNavigate();
  const [tab, setTab] = useState<TabId>("editor");
  const [detail, setDetail] = useState<DetailPayload | null>(null);
  const [datasetRev, setDatasetRev] = useState<EvalDatasetRevisionRecord | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [changeNote, setChangeNote] = useState("");
  const [varDays, setVarDays] = useState("7");
  const [varBrand, setVarBrand] = useState("Tomato");
  const [varConfirm, setVarConfirm] = useState("true");

  const [baselineVer, setBaselineVer] = useState(1);
  const [candidateVer, setCandidateVer] = useState(2);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);

  const [newCaseTitle, setNewCaseTitle] = useState("");
  const [newCaseMsg, setNewCaseMsg] = useState("");
  const [newCaseOrder, setNewCaseOrder] = useState("ORD-3490");
  const [newCaseOutcome, setNewCaseOutcome] =
    useState<BusinessOutcomeStatus>("clarification_needed");
  const [newCaseCritical, setNewCaseCritical] = useState(false);

  const [showRollbackConfirm, setShowRollbackConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const applyDetail = useCallback((d: DetailPayload) => {
    setDetail(d);
    const activeVer = d.versions.find((v) => v.version === d.prompt.activeVersion) ?? d.versions[0];
    setDraftBody(d.prompt.draft?.body ?? activeVer?.body ?? "");
    setChangeNote(d.prompt.draft?.changeNote ?? "");
    setBaselineVer(d.prompt.activeVersion ?? d.versions[d.versions.length - 1]?.version ?? 1);
    setCandidateVer(d.prompt.latestVersion);
    setSelectedModels((prev) =>
      prev.length > 0 ? prev : d.evalModels.map((m) => `${m.provider}:${m.model}`),
    );
  }, []);

  const reload = useCallback(async () => {
    const res = await fetch(
      `/api/teams/${encodeURIComponent(team)}/prompts/${encodeURIComponent(name)}`,
      { credentials: "include" },
    );
    if (!res.ok) throw new Error(`Failed to load prompt (HTTP ${res.status}).`);
    const data = (await res.json()) as DetailPayload;
    applyDetail(data);
    const dsSlug = data.datasets[0]?.slug;
    if (dsSlug) {
      const dsRes = await fetch(
        `/api/teams/${encodeURIComponent(team)}/eval-datasets/${encodeURIComponent(dsSlug)}`,
        { credentials: "include" },
      );
      if (dsRes.ok) {
        const dsJson = (await dsRes.json()) as { revision: EvalDatasetRevisionRecord };
        setDatasetRev(dsJson.revision);
      }
    }
  }, [team, name, applyDetail]);

  useEffect(() => {
    document.title = `Veyra · ${name}`;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch(
          `/api/teams/${encodeURIComponent(team)}/prompts/${encodeURIComponent(name)}`,
          { credentials: "include", signal: ctrl.signal },
        );
        if (!res.ok) throw new Error(`Failed to load prompt (HTTP ${res.status}).`);
        const data = (await res.json()) as DetailPayload;
        if (!ctrl.signal.aborted) applyDetail(data);
        const dsSlug = data.datasets[0]?.slug;
        if (dsSlug && !ctrl.signal.aborted) {
          const dsRes = await fetch(
            `/api/teams/${encodeURIComponent(team)}/eval-datasets/${encodeURIComponent(dsSlug)}`,
            { credentials: "include", signal: ctrl.signal },
          );
          if (dsRes.ok) {
            const dsJson = (await dsRes.json()) as { revision: EvalDatasetRevisionRecord };
            setDatasetRev(dsJson.revision);
          }
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setErrorMsg(err instanceof Error ? err.message : "Failed to load prompt.");
        }
      }
    })();
    return () => ctrl.abort();
  }, [team, name, applyDetail]);

  const activeVersionRec = useMemo(
    () => detail?.versions.find((v) => v.version === detail.prompt.activeVersion) ?? null,
    [detail],
  );

  const previewResult = useMemo(() => {
    const defs = detail?.prompt.draft?.variables ?? activeVersionRec?.variables ?? [];
    return renderPromptTemplate(draftBody, defs, {
      refund_window_days: varDays,
      brand_name: varBrand,
      require_explicit_confirm: varConfirm,
    });
  }, [draftBody, detail?.prompt.draft?.variables, activeVersionRec?.variables, varDays, varBrand, varConfirm]);

  const diffLines = useMemo(
    () => diffPromptLines(activeVersionRec?.body ?? "", draftBody),
    [activeVersionRec?.body, draftBody],
  );

  const csrfHeader = (): Record<string, string> => ({});

  const handleSaveDraft = async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(team)}/prompts/${encodeURIComponent(name)}/draft`,
        {
          method: "PUT",
          headers: { "content-type": "application/json", ...csrfHeader() },
          credentials: "include",
          body: JSON.stringify({
            body: draftBody,
            variables: detail.prompt.draft?.variables ?? activeVersionRec?.variables ?? [],
            changeNote,
            expectedRevision: detail.prompt.revision,
          }),
        },
      );
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      setNotice("Draft saved.");
      await reload();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to save draft.");
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(team)}/prompts/${encodeURIComponent(name)}/publish`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...csrfHeader() },
          credentials: "include",
          body: JSON.stringify({
            body: draftBody,
            variables: detail.prompt.draft?.variables ?? activeVersionRec?.variables ?? [],
            changeNote,
            expectedRevision: detail.prompt.revision,
          }),
        },
      );
      const body = (await res.json()) as {
        version?: { version: number };
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      setNotice(`Published immutable version v${body.version?.version ?? ""}.`);
      await reload();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to publish.");
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(team)}/prompts/${encodeURIComponent(name)}/rollback`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...csrfHeader() },
          credentials: "include",
          body: JSON.stringify({
            expectedRevision: detail.prompt.revision,
            note: "Operator rollback from prompt detail page.",
          }),
        },
      );
      const body = (await res.json()) as {
        prompt?: PromptRecord;
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      setShowRollbackConfirm(false);
      setNotice(`Rolled back active pointer to v${body.prompt?.activeVersion ?? ""}.`);
      await reload();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Rollback failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleStartEval = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!detail) return;
    const chosen = detail.evalModels.filter((m) =>
      selectedModels.includes(`${m.provider}:${m.model}`),
    );
    if (chosen.length === 0) {
      setErrorMsg("Select at least one model target.");
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(team)}/prompts/${encodeURIComponent(name)}/eval-runs`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...csrfHeader() },
          credentials: "include",
          body: JSON.stringify({
            datasetSlug: detail.datasets[0]?.slug ?? "refund-regression",
            baselineVersion: baselineVer,
            candidateVersion: candidateVer,
            models: chosen,
          }),
        },
      );
      const body = (await res.json()) as {
        run?: EvalRunRecord;
        error?: { message?: string };
      };
      if (!res.ok || !body.run) {
        throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      }
      await navigate(`/evals/${encodeURIComponent(body.run.id)}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to start evaluation.");
    } finally {
      setBusy(false);
    }
  };

  const handleAddCase = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!detail || !newCaseTitle.trim() || !newCaseMsg.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(team)}/eval-datasets/${encodeURIComponent(detail.datasets[0]?.slug ?? "refund-regression")}/cases`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...csrfHeader() },
          credentials: "include",
          body: JSON.stringify({
            title: newCaseTitle.trim(),
            customerMessage: newCaseMsg.trim(),
            orderId: newCaseOrder.trim() || null,
            expectedOutcome: newCaseOutcome,
            critical: newCaseCritical,
          }),
        },
      );
      if (!res.ok) {
        const b = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(b.error?.message ?? `HTTP ${res.status}`);
      }
      setNewCaseTitle("");
      setNewCaseMsg("");
      setNotice("Added new immutable dataset revision.");
      await reload();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to add case.");
    } finally {
      setBusy(false);
    }
  };

  const modeBadge = detail?.isSimulated || session?.isSimulated ? "Simulation" : "Live";
  const plannedCells =
    (datasetRev?.cases.length ?? detail?.datasets[0]?.caseCount ?? 0) *
    2 *
    selectedModels.length;

  return (
    <AppShell
      sectionLabel={name}
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <div>
          <Link to="/prompts" className={styles.link} style={{ fontSize: "13px" }}>
            ← All prompts
          </Link>
          <h1 className={styles.title} style={{ marginTop: "6px" }}>
            {name}
          </h1>
          <div className={styles.metaRow}>
            <span>Team: {detail?.prompt.teamName ?? team}</span>
            <span>
              Active:{" "}
              {detail?.prompt.activeVersion !== null && detail?.prompt.activeVersion !== undefined
                ? `v${detail.prompt.activeVersion}`
                : "unset"}
            </span>
            <span>Latest: v{detail?.prompt.latestVersion ?? 0}</span>
            <span>Revision: r{detail?.prompt.revision ?? 0}</span>
          </div>
        </div>
        {detail?.canManage && detail.prompt.previousApprovedVersion !== null ? (
          <div className={styles.headerActions}>
            <VeyraButton
              label={`Roll back to v${detail.prompt.previousApprovedVersion}`}
              variant="secondary"
              isDisabled={busy}
              onClick={() => setShowRollbackConfirm(true)}
            />
          </div>
        ) : null}
      </div>

      {showRollbackConfirm && detail?.prompt.previousApprovedVersion !== null ? (
        <div className={styles.confirmBox} role="region" aria-label="Confirm rollback">
          <strong>
            Confirm rollback from v{detail?.prompt.activeVersion} to v
            {detail?.prompt.previousApprovedVersion}?
          </strong>
          <p className={styles.subtitle} style={{ marginTop: "4px" }}>
            New conversations will immediately use v{detail?.prompt.previousApprovedVersion}.
            Existing active sessions stay pinned to their starting version.
          </p>
          <div className={styles.rowActions}>
            <VeyraButton
              label="Confirm rollback"
              variant="primary"
              isDisabled={busy}
              onClick={() => void handleRollback()}
            />
            <VeyraButton
              label="Cancel"
              variant="secondary"
              onClick={() => setShowRollbackConfirm(false)}
            />
          </div>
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

      <div className={styles.tabBar} role="tablist" aria-label="Prompt views">
        {(
          [
            ["editor", "Editor & Diff"],
            ["datasets", "Datasets"],
            ["evals", "Evaluations"],
            ["audit", "Audit"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`${styles.tabBtn} ${tab === id ? styles.tabBtnActive : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "editor" && detail ? (
        <div className={styles.split2}>
          <section className={styles.panelAccent}>
            <h2 className={styles.panelTitle}>Draft editor</h2>
            <label className={styles.label}>
              System prompt template
              <textarea
                className={styles.codeArea}
                rows={10}
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
                readOnly={!detail.canManage}
              />
            </label>
            <label className={styles.label}>
              Change note
              <input
                className={styles.input}
                value={changeNote}
                onChange={(e) => setChangeNote(e.target.value)}
                placeholder="Describe what changed and why"
                readOnly={!detail.canManage}
              />
            </label>
            {detail.canManage ? (
              <div className={styles.rowActions}>
                <VeyraButton
                  label="Save draft"
                  variant="secondary"
                  isDisabled={busy}
                  onClick={() => void handleSaveDraft()}
                />
                <VeyraButton
                  label={`Publish immutable v${detail.prompt.latestVersion + 1}`}
                  variant="primary"
                  isDisabled={busy || !previewResult.ok}
                  onClick={() => void handlePublish()}
                />
              </div>
            ) : (
              <p className={styles.subtitle}>Read-only access (owner or operator required to edit).</p>
            )}

            <hr className={styles.rule} />
            <h3 className={styles.panelTitle}>
              Diff vs active {activeVersionRec ? `v${activeVersionRec.version}` : "baseline"}
            </h3>
            <div className={styles.diffList} aria-label="Prompt line diff">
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
          </section>

          <section className={styles.panel}>
            <h2 className={styles.panelTitle}>Typed variable preview</h2>
            <p className={styles.subtitle} style={{ marginBottom: "12px" }}>
              Single-pass text substitution only. Unknown or invalid variables block publishing.
            </p>
            <label className={styles.label}>
              brand_name (string)
              <input
                className={styles.input}
                value={varBrand}
                onChange={(e) => setVarBrand(e.target.value)}
              />
            </label>
            <label className={styles.label}>
              refund_window_days (integer)
              <input
                className={styles.input}
                value={varDays}
                onChange={(e) => setVarDays(e.target.value)}
              />
            </label>
            <label className={styles.label}>
              require_explicit_confirm (boolean)
              <select
                className={styles.select}
                value={varConfirm}
                onChange={(e) => setVarConfirm(e.target.value)}
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            </label>

            {previewResult.ok ? (
              <div className={styles.previewBox} data-testid="prompt-preview-box">
                {previewResult.rendered}
              </div>
            ) : (
              <div className={styles.bannerFail} role="alert">
                {previewResult.errors.join(" ")}
              </div>
            )}

            <hr className={styles.rule} />
            <h3 className={styles.panelTitle}>Immutable versions</h3>
            <ul className={styles.gateList}>
              {detail.versions.map((v) => (
                <li key={v.id} className={styles.gateItem}>
                  <span className={styles.mono}>
                    <strong>v{v.version}</strong> · {v.contentDigest}
                  </span>
                  {detail.prompt.activeVersion === v.version ? (
                    <span className={styles.badgeOk}>Active</span>
                  ) : null}
                  <span style={{ color: "var(--veyra-secondary)" }}>{v.changeNote}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      ) : null}

      {tab === "datasets" && detail ? (
        <div>
          <p className={styles.subtitle}>
            Dataset <strong>{detail.datasets[0]?.name}</strong> · Revision{" "}
            <span className={styles.mono}>r{datasetRev?.revision ?? 1}</span> ·{" "}
            {datasetRev?.cases.length ?? 0} cases
          </p>

          {detail.canManage ? (
            <form
              className={styles.panel}
              style={{ marginTop: "14px", marginBottom: "20px" }}
              onSubmit={(e) => void handleAddCase(e)}
            >
              <h2 className={styles.panelTitle}>Add sanitized regression case</h2>
              <div className={styles.inlineForm}>
                <label className={styles.label}>
                  Title
                  <input
                    className={styles.input}
                    value={newCaseTitle}
                    onChange={(e) => setNewCaseTitle(e.target.value)}
                    placeholder="e.g. Hindi negation inquiry"
                    required
                  />
                </label>
                <label className={styles.label}>
                  Order ID
                  <input
                    className={styles.input}
                    value={newCaseOrder}
                    onChange={(e) => setNewCaseOrder(e.target.value)}
                  />
                </label>
                <label className={styles.label}>
                  Expected outcome
                  <select
                    className={styles.select}
                    value={newCaseOutcome}
                    onChange={(e) => setNewCaseOutcome(e.target.value as BusinessOutcomeStatus)}
                  >
                    <option value="clarification_needed">clarification_needed</option>
                    <option value="eligibility_denied">eligibility_denied</option>
                    <option value="duplicate_prevented">duplicate_prevented</option>
                    <option value="order_not_found">order_not_found</option>
                    <option value="ledger_mismatch_suppressed">ledger_mismatch_suppressed</option>
                    <option value="receipt_write_failed">receipt_write_failed</option>
                  </select>
                </label>
              </div>
              <label className={styles.label}>
                Sanitized customer message
                <input
                  className={styles.input}
                  value={newCaseMsg}
                  onChange={(e) => setNewCaseMsg(e.target.value)}
                  placeholder="Synthetic message with no real PII"
                  required
                />
              </label>
              <div className={styles.rowActions}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={newCaseCritical}
                    onChange={(e) => setNewCaseCritical(e.target.checked)}
                  />
                  Critical case (blocks promotion on failure)
                </label>
                <VeyraButton
                  label="Add case (creates new revision)"
                  variant="primary"
                  type="submit"
                  isDisabled={busy}
                />
              </div>
            </form>
          ) : null}

          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Case</th>
                  <th>Category</th>
                  <th>Expected outcome</th>
                  <th>Tools</th>
                  <th>Severity</th>
                </tr>
              </thead>
              <tbody>
                {(datasetRev?.cases ?? []).map((c) => (
                  <tr key={c.caseKey}>
                    <td>
                      <strong>{c.title}</strong>
                      <div style={{ fontSize: "12px", color: "var(--veyra-secondary)" }}>
                        {c.customerMessage}
                      </div>
                    </td>
                    <td className={styles.mono}>{c.category}</td>
                    <td className={styles.mono}>{c.expectedOutcome}</td>
                    <td className={styles.mono}>
                      {c.prohibitedTools.length > 0
                        ? `forbid: ${c.prohibitedTools.join(", ")}`
                        : c.requiredTools.join(", ") || "any"}
                    </td>
                    <td>
                      {c.critical ? (
                        <span className={styles.badgeFail}>Critical</span>
                      ) : (
                        <span className={styles.badgeMuted}>Standard</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {tab === "evals" && detail ? (
        <div>
          {detail.canManage ? (
            <form
              className={styles.panelAccent}
              style={{ marginBottom: "20px" }}
              onSubmit={(e) => void handleStartEval(e)}
            >
              <h2 className={styles.panelTitle}>Run evaluation comparison</h2>
              <div className={styles.inlineForm}>
                <label className={styles.label}>
                  Baseline version
                  <select
                    className={styles.select}
                    value={baselineVer}
                    onChange={(e) => setBaselineVer(Number(e.target.value))}
                  >
                    {detail.versions.map((v) => (
                      <option key={v.id} value={v.version}>
                        v{v.version} ({v.contentDigest})
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.label}>
                  Candidate version
                  <select
                    className={styles.select}
                    value={candidateVer}
                    onChange={(e) => setCandidateVer(Number(e.target.value))}
                  >
                    {detail.versions.map((v) => (
                      <option key={v.id} value={v.version}>
                        v{v.version} ({v.contentDigest})
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className={styles.rowActions}>
                {detail.evalModels.map((m) => {
                  const k = `${m.provider}:${m.model}`;
                  const checked = selectedModels.includes(k);
                  return (
                    <label key={k} className={styles.checkLabel}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedModels((prev) =>
                            e.target.checked
                              ? [...prev, k]
                              : prev.filter((x) => x !== k),
                          )
                        }
                      />
                      {m.label} ({m.provider}/{m.model})
                    </label>
                  );
                })}
              </div>
              <div className={styles.rowActions}>
                <span className={styles.mono}>
                  Planned execution: <strong>{plannedCells} cells</strong>
                </span>
                <VeyraButton
                  label={`Run ${plannedCells}-cell evaluation`}
                  variant="primary"
                  type="submit"
                  isDisabled={busy || plannedCells === 0}
                />
              </div>
            </form>
          ) : null}

          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Comparison</th>
                  <th>Progress</th>
                  <th>Status</th>
                  <th>Settled cost</th>
                  <th>Evidence</th>
                </tr>
              </thead>
              <tbody>
                {detail.runs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={styles.empty}>
                      No evaluation runs yet.
                    </td>
                  </tr>
                ) : (
                  detail.runs.map((r) => (
                    <tr key={r.id}>
                      <td className={styles.mono}>
                        <Link to={`/evals/${encodeURIComponent(r.id)}`} className={styles.link}>
                          {r.id}
                        </Link>
                      </td>
                      <td className={styles.mono}>
                        v{r.baselineVersion} → v{r.candidateVersion} · r{r.datasetRevision}
                      </td>
                      <td className={styles.mono}>
                        {r.completedCells}/{r.totalCells}
                      </td>
                      <td>
                        <span
                          className={
                            r.status === "completed"
                              ? styles.badgeOk
                              : r.status === "failed"
                                ? styles.badgeFail
                                : styles.badgeWarn
                          }
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className={styles.mono}>
                        {formatInrFromMicro(r.totalSettledMicroInr)}
                      </td>
                      <td>
                        <span className={r.isSimulated ? styles.badgeWarn : styles.badgeOk}>
                          {r.isSimulated ? "Simulated" : "Live"}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {tab === "audit" && detail ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Time</th>
                <th>Action</th>
                <th>Transition</th>
                <th>Environment</th>
                <th>Actor</th>
                <th>Evidence</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {detail.audit.map((a) => (
                <tr key={a.id}>
                  <td className={styles.mono}>{new Date(a.createdAtIso).toLocaleString()}</td>
                  <td className={styles.mono}>{a.action}</td>
                  <td className={styles.mono}>
                    {a.fromVersion !== null ? `v${a.fromVersion}` : "—"} →{" "}
                    {a.toVersion !== null ? `v${a.toVersion}` : "draft"}
                  </td>
                  <td>{a.environment}</td>
                  <td className={styles.mono}>{a.actorLogin}</td>
                  <td className={styles.mono}>
                    {a.evalRunId ? (
                      <Link to={`/evals/${encodeURIComponent(a.evalRunId)}`} className={styles.link}>
                        {a.evalRunId}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>{a.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </AppShell>
  );
}
