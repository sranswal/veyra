import { useEffect, useState, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import {
  computeBudgetImpact,
  formatInrFromMicro,
  formatInteger,
  type ApiKeySummary,
  type BudgetHealthState,
  type WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  ApiAccessError,
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import styles from "./TeamDetailPage.module.css";

interface TeamDetailPageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

function stateLabel(s: BudgetHealthState): string {
  switch (s) {
    case "ok":
      return "Within cap";
    case "zero":
      return "Zero cap (blocked)";
    case "exhausted":
      return "Exhausted";
    case "overage":
      return "Overage";
    case "uncapped":
      return "Uncapped";
    case "unavailable":
      return "Ledger unavailable";
  }
}

function parseOptionalInrToMicro(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1_000_000) : null;
}

function parseOptionalInt(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function TeamDetailPage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: TeamDetailPageProps) {
  const { slug = "" } = useParams<{ slug: string }>();
  const queryClient = useQueryClient();

  const scopeKey = `${slug}:${session?.userId ?? "anon"}`;
  // Ephemeral one-time secret state scoped strictly to (teamSlug, userId) — NEVER in query cache, URL, or storage.
  const [issuedSecretState, setIssuedSecretState] = useState<{
    scopeKey: string;
    label: string;
    prefix: string;
    secret: string;
  } | null>(null);
  const issuedSecret =
    issuedSecretState && issuedSecretState.scopeKey === scopeKey
      ? issuedSecretState
      : null;
  const setIssuedSecret = (
    next: { label: string; prefix: string; secret: string } | null,
  ) => {
    setIssuedSecretState(next ? { scopeKey, ...next } : null);
  };
  const [copied, setCopied] = useState(false);

  const [showIssueForm, setShowIssueForm] = useState(false);
  const [keyLabel, setKeyLabel] = useState("");
  const [keyRpm, setKeyRpm] = useState("60");
  const [keyError, setKeyError] = useState<string | null>(null);
  const [issuing, setIssuing] = useState(false);

  const [confirmRevoke, setConfirmRevoke] = useState<ApiKeySummary | null>(null);
  const [revoking, setRevoking] = useState(false);

  const [showLimitEditor, setShowLimitEditor] = useState(false);
  const [editBudgetInr, setEditBudgetInr] = useState("");
  const [editTokens, setEditTokens] = useState("");
  const [editCeilingInr, setEditCeilingInr] = useState("");
  const [editCeilingTokens, setEditCeilingTokens] = useState("");
  const [confirmReduction, setConfirmReduction] = useState(false);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [savingLimits, setSavingLimits] = useState(false);

  const query = useQuery({
    queryKey: ["team-detail", repository.mode, session?.userId ?? "anon", slug],
    enabled: repository.getTeamDetail !== undefined && slug.length > 0,
    queryFn: ({ signal }) => {
      if (!repository.getTeamDetail) throw new Error("Team detail API unavailable.");
      return repository.getTeamDetail(slug, signal);
    },
    retry: false,
  });

  const detail = query.data ?? null;

  useEffect(() => {
    document.title = detail ? `Veyra · ${detail.team.name}` : `Veyra · ${slug}`;
  }, [detail, slug]);

  const openLimitEditor = () => {
    if (!detail) return;
    setEditBudgetInr(detail.inr.limit === null ? "" : String(detail.inr.limit / 1_000_000));
    setEditTokens(detail.tokens.limit === null ? "" : String(detail.tokens.limit));
    setEditCeilingInr(detail.inr.ceiling === null ? "" : String(detail.inr.ceiling / 1_000_000));
    setEditCeilingTokens(detail.tokens.ceiling === null ? "" : String(detail.tokens.ceiling));
    setConfirmReduction(false);
    setLimitError(null);
    setShowLimitEditor(true);
  };

  const inrPreview = detail
    ? computeBudgetImpact({
        currentLimit: detail.inr.limit,
        proposedLimit: parseOptionalInrToMicro(editBudgetInr),
        settled: detail.inr.settled,
        reserved: detail.inr.reserved,
      })
    : null;
  const tokPreview = detail
    ? computeBudgetImpact({
        currentLimit: detail.tokens.limit,
        proposedLimit: parseOptionalInt(editTokens),
        settled: detail.tokens.settled,
        reserved: detail.tokens.reserved,
      })
    : null;
  const needsReductionConfirm = Boolean(inrPreview?.isReduction || tokPreview?.isReduction);

  const handleSaveLimits = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!detail || !repository.updateTeamLimits) return;
    if (needsReductionConfirm && !confirmReduction) {
      setLimitError("Confirm the limit reduction before saving.");
      return;
    }
    setLimitError(null);
    setSavingLimits(true);
    try {
      await repository.updateTeamLimits(slug, {
        expectedVersion: detail.team.version,
        budgetMicroInr: parseOptionalInrToMicro(editBudgetInr),
        tokenBudget: parseOptionalInt(editTokens),
        ...(detail.permissions.canEditCeilings
          ? {
              ceilingMicroInr: parseOptionalInrToMicro(editCeilingInr),
              ceilingTokenBudget: parseOptionalInt(editCeilingTokens),
            }
          : {}),
      });
      setShowLimitEditor(false);
      await queryClient.invalidateQueries({ queryKey: ["team-detail"] });
      await queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) {
      if (err instanceof ApiAccessError && err.status === 409) {
        setLimitError(`${err.message} Click Refresh to reload the latest version.`);
      } else {
        setLimitError(err instanceof Error ? err.message : "Could not update limits.");
      }
    } finally {
      setSavingLimits(false);
    }
  };

  const handleIssueKey = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!repository.issueApiKey) return;
    setKeyError(null);
    setIssuing(true);
    try {
      const rpmParsed = keyRpm.trim() === "" ? null : Number(keyRpm);
      const issued = await repository.issueApiKey(slug, {
        label: keyLabel.trim(),
        rpmLimit: rpmParsed !== null && Number.isInteger(rpmParsed) ? rpmParsed : null,
      });
      setIssuedSecret({
        label: issued.key.label,
        prefix: issued.key.keyPrefix,
        secret: issued.secret,
      });
      setCopied(false);
      setKeyLabel("");
      setShowIssueForm(false);
      await queryClient.invalidateQueries({ queryKey: ["team-detail"] });
      await queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : "Could not issue API key.");
    } finally {
      setIssuing(false);
    }
  };

  const handleRevoke = async () => {
    if (!confirmRevoke || !repository.revokeApiKey) return;
    setRevoking(true);
    try {
      await repository.revokeApiKey(slug, confirmRevoke.id);
      setConfirmRevoke(null);
      await queryClient.invalidateQueries({ queryKey: ["team-detail"] });
      await queryClient.invalidateQueries({ queryKey: ["teams"] });
    } finally {
      setRevoking(false);
    }
  };

  const handleCopy = async () => {
    if (!issuedSecret) return;
    try {
      await navigator.clipboard.writeText(issuedSecret.secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const modeBadge = detail?.isSimulated
    ? `${session?.environment ?? "Sandbox"} · Simulation`
    : `${session?.environment ?? "Local"} · Live`;

  if (query.isError) {
    return (
      <AppShell
        sectionLabel={slug}
        modeBadge={modeBadge}
        session={session ?? null}
        {...(personas ? { personas } : {})}
        {...(onPersonaSelect ? { onPersonaSelect } : {})}
        {...(onLogout ? { onLogout } : {})}
        showSubnav={true}
      >
        <Link to="/teams" className={styles.backLink}>← Teams</Link>
        <section className={styles.stateBox} role="alert">
          <h1 className={styles.stateTitle}>Cannot open team</h1>
          <p>{query.error instanceof Error ? query.error.message : "Access denied or unavailable."}</p>
        </section>
      </AppShell>
    );
  }

  if (!detail) {
    return (
      <AppShell sectionLabel={slug} modeBadge={modeBadge} session={session ?? null} showSubnav={true}>
        <section className={styles.stateBox} aria-busy="true">
          <h1 className={styles.stateTitle}>Loading team statement</h1>
        </section>
      </AppShell>
    );
  }

  return (
    <AppShell
      sectionLabel={detail.team.name}
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <Link to="/teams" className={styles.backLink}>← Teams</Link>
      <h1 className={styles.title}>{detail.team.name}</h1>
      <div className={styles.metaLine}>
        {detail.team.slug} / {detail.team.environment} / Owner:{" "}
        {detail.team.ownerLogin ? `@${detail.team.ownerLogin}` : "Unassigned"} / Period:{" "}
        {detail.periodKey}
        {detail.team.isEvalTeam ? " / Evaluation team" : ""}
      </div>
      <p className={styles.periodNote}>{detail.periodBoundaryNote}</p>

      <hr className={styles.rule} />

      <div className={styles.sectionHeadRow}>
        <h2 className={styles.sectionTitle}>Monthly account statement</h2>
        <div className={styles.actions} style={{ marginTop: 0 }}>
          {detail.permissions.canEditOperatingLimits ? (
            <VeyraButton
              label={showLimitEditor ? "Close editor" : "Edit limits"}
              variant="secondary"
              onClick={() => (showLimitEditor ? setShowLimitEditor(false) : openLimitEditor())}
            />
          ) : null}
          <VeyraButton label="Refresh" variant="quiet" onClick={() => void query.refetch()} />
        </div>
      </div>

      {showLimitEditor ? (
        <form className={styles.panel} onSubmit={(e) => void handleSaveLimits(e)}>
          <h3 className={styles.sectionTitle} style={{ fontSize: 16, marginBottom: 12 }}>
            Edit limits (version {detail.team.version})
          </h3>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span>Operating INR limit (blank = uncapped)</span>
              <input
                className={styles.input}
                type="number"
                min="0"
                step="0.001"
                value={editBudgetInr}
                onChange={(e) => setEditBudgetInr(e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span>Operating token limit (blank = uncapped)</span>
              <input
                className={styles.input}
                type="number"
                min="0"
                step="1"
                value={editTokens}
                onChange={(e) => setEditTokens(e.target.value)}
              />
            </label>
            {detail.permissions.canEditCeilings ? (
              <>
                <label className={styles.field}>
                  <span>Platform ceiling INR (operator only)</span>
                  <input
                    className={styles.input}
                    type="number"
                    min="0"
                    step="0.001"
                    value={editCeilingInr}
                    onChange={(e) => setEditCeilingInr(e.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  <span>Platform ceiling tokens (operator only)</span>
                  <input
                    className={styles.input}
                    type="number"
                    min="0"
                    step="1"
                    value={editCeilingTokens}
                    onChange={(e) => setEditCeilingTokens(e.target.value)}
                  />
                </label>
              </>
            ) : null}
          </div>

          {inrPreview ? (
            <div className={`${styles.previewBox} ${inrPreview.wouldStopNewTraffic ? styles.previewWarn : ""}`}>
              <strong>Budget impact preview (INR): </strong>
              Available changes from{" "}
              {inrPreview.availableBefore === null ? "Uncapped" : formatInrFromMicro(inrPreview.availableBefore)}{" "}
              to{" "}
              {inrPreview.availableAfter === null ? "Uncapped" : formatInrFromMicro(inrPreview.availableAfter)}.
              {inrPreview.wouldStopNewTraffic
                ? " New billable traffic would stop immediately until reset or cap increase."
                : " Active commitments remain preserved."}
            </div>
          ) : null}

          {needsReductionConfirm ? (
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={confirmReduction}
                onChange={(e) => setConfirmReduction(e.target.checked)}
              />
              <span>I confirm reducing this team’s limit and its immediate effect on new traffic.</span>
            </label>
          ) : null}

          {limitError ? <p className={styles.panelError} role="alert">{limitError}</p> : null}

          <div className={styles.actions}>
            <VeyraButton label={savingLimits ? "Saving" : "Save limits"} variant="primary" type="submit" isDisabled={savingLimits} />
            <VeyraButton label="Cancel" variant="secondary" onClick={() => setShowLimitEditor(false)} />
          </div>
        </form>
      ) : null}

      <div className={styles.statementGrid}>
        <section className={styles.statementPaper} aria-label="INR budget statement">
          <div className={styles.statementHeader}>
            <h3 className={styles.sectionTitle}>INR spend</h3>
            <span className={`${styles.stateTag} ${detail.inr.state === "overage" || detail.inr.state === "exhausted" || detail.inr.state === "zero" ? styles.stateBad : detail.inr.state === "ok" ? styles.stateOk : ""}`}>
              {stateLabel(detail.inr.state)}
            </span>
          </div>
          <dl className={styles.ledgerList}>
            <div className={styles.ledgerRow}>
              <dt>Operating limit</dt>
              <dd>{detail.inr.limit === null ? "Uncapped" : formatInrFromMicro(detail.inr.limit)}</dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt>Platform ceiling</dt>
              <dd>{detail.inr.ceiling === null ? "Uncapped" : formatInrFromMicro(detail.inr.ceiling)}</dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt>Settled</dt>
              <dd>{formatInrFromMicro(detail.inr.settled)}</dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt>Reserved (total)</dt>
              <dd>{formatInrFromMicro(detail.inr.reserved)}</dd>
            </div>
            <div className={`${styles.ledgerRow} ${styles.ledgerSubRow}`}>
              <dt>↳ Uncertain pending holds (included above)</dt>
              <dd>{formatInrFromMicro(detail.inr.pendingSubset)}</dd>
            </div>
            <div className={`${styles.ledgerRow} ${styles.ledgerTotalRow}`}>
              <dt>Available</dt>
              <dd>{detail.inr.available === null ? "Uncapped" : formatInrFromMicro(detail.inr.available)}</dd>
            </div>
          </dl>
          {detail.hasUnpricedActivity ? (
            <p className={styles.periodNote}>Includes unpriced activity; pricing must be configured for accurate INR caps.</p>
          ) : null}
        </section>

        <section className={styles.statementPaper} aria-label="Token budget statement">
          <div className={styles.statementHeader}>
            <h3 className={styles.sectionTitle}>Tokens</h3>
            <span className={`${styles.stateTag} ${detail.tokens.state === "overage" || detail.tokens.state === "exhausted" || detail.tokens.state === "zero" ? styles.stateBad : detail.tokens.state === "ok" ? styles.stateOk : ""}`}>
              {stateLabel(detail.tokens.state)}
            </span>
          </div>
          <dl className={styles.ledgerList}>
            <div className={styles.ledgerRow}>
              <dt>Operating limit</dt>
              <dd>{detail.tokens.limit === null ? "Uncapped" : formatInteger(detail.tokens.limit)}</dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt>Platform ceiling</dt>
              <dd>{detail.tokens.ceiling === null ? "Uncapped" : formatInteger(detail.tokens.ceiling)}</dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt>Settled</dt>
              <dd>{formatInteger(detail.tokens.settled)}</dd>
            </div>
            <div className={styles.ledgerRow}>
              <dt>Reserved (total)</dt>
              <dd>{formatInteger(detail.tokens.reserved)}</dd>
            </div>
            <div className={`${styles.ledgerRow} ${styles.ledgerSubRow}`}>
              <dt>↳ Uncertain pending holds (included above)</dt>
              <dd>{formatInteger(detail.tokens.pendingSubset)}</dd>
            </div>
            <div className={`${styles.ledgerRow} ${styles.ledgerTotalRow}`}>
              <dt>Available</dt>
              <dd>{detail.tokens.available === null ? "Uncapped" : formatInteger(detail.tokens.available)}</dd>
            </div>
          </dl>
        </section>
      </div>

      {detail.permissions.canViewKeysAndAudit ? (
        <>
          <hr className={styles.rule} />
          <div className={styles.sectionHeadRow}>
            <h2 className={styles.sectionTitle}>API keys</h2>
            {detail.permissions.canManageKeys ? (
              <VeyraButton
                label={showIssueForm ? "Close" : "Issue key"}
                variant={showIssueForm ? "secondary" : "primary"}
                onClick={() => setShowIssueForm((v) => !v)}
              />
            ) : null}
          </div>

          {issuedSecret ? (
            <div className={styles.panelWarn} role="status">
              <strong>Copy this key now — it will not be shown again ({issuedSecret.label})</strong>
              <code className={styles.secretCode} data-testid="one-time-secret">{issuedSecret.secret}</code>
              <p className={styles.periodNote}>
                Example (PowerShell): <code>$env:VEYRA_API_KEY=&quot;&lt;paste-issued-key&gt;&quot;</code>
              </p>
              <div className={styles.actions}>
                <VeyraButton label={copied ? "Copied" : "Copy key"} variant="primary" onClick={() => void handleCopy()} />
                <VeyraButton label="Dismiss and clear" variant="secondary" onClick={() => setIssuedSecret(null)} />
              </div>
            </div>
          ) : null}

          {showIssueForm && detail.permissions.canManageKeys ? (
            <form className={styles.panel} onSubmit={(e) => void handleIssueKey(e)}>
              <h3 className={styles.sectionTitle} style={{ fontSize: 16, marginBottom: 12 }}>Issue named API key</h3>
              <div className={styles.formGrid}>
                <label className={styles.field}>
                  <span>Key label</span>
                  <input
                    required
                    className={styles.input}
                    value={keyLabel}
                    onChange={(e) => setKeyLabel(e.target.value)}
                    placeholder="support-prod-worker"
                  />
                </label>
                <label className={styles.field}>
                  <span>Per-key RPM limit</span>
                  <input
                    className={styles.input}
                    type="number"
                    min="1"
                    max="10000"
                    value={keyRpm}
                    onChange={(e) => setKeyRpm(e.target.value)}
                  />
                </label>
              </div>
              {keyError ? <p className={styles.panelError} role="alert">{keyError}</p> : null}
              <div className={styles.actions}>
                <VeyraButton label={issuing ? "Issuing" : "Generate key"} variant="primary" type="submit" isDisabled={issuing} />
                <VeyraButton label="Cancel" variant="secondary" onClick={() => setShowIssueForm(false)} />
              </div>
            </form>
          ) : null}

          {confirmRevoke ? (
            <div className={styles.panelWarn} role="alertdialog" aria-label="Confirm key revocation">
              <strong>
                Revoke key “{confirmRevoke.label}” ({confirmRevoke.keyPrefix}…) for {detail.team.name}?
              </strong>
              <p className={styles.periodNote}>
                Subsequent gateway requests using this key will immediately receive HTTP 401.
              </p>
              <div className={styles.actions}>
                <VeyraButton label={revoking ? "Revoking" : "Confirm revoke"} variant="primary" isDisabled={revoking} onClick={() => void handleRevoke()} />
                <VeyraButton label="Cancel" variant="secondary" onClick={() => setConfirmRevoke(null)} />
              </div>
            </div>
          ) : null}

          <div className={styles.tablePaper}>
            {detail.keys.length === 0 ? (
              <div style={{ padding: 20, fontSize: 14, color: "var(--veyra-secondary)" }}>
                No API keys issued for this team yet.
              </div>
            ) : (
              <>
                <div className={styles.tableWrapDesktop}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th scope="col">Label</th>
                        <th scope="col">Prefix</th>
                        <th scope="col" className={styles.numCol}>RPM</th>
                        <th scope="col">Status</th>
                        <th scope="col">Last used</th>
                        {detail.permissions.canManageKeys ? <th scope="col" className={styles.numCol}>Action</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {detail.keys.map((k) => (
                        <tr key={k.id}>
                          <td>{k.label}</td>
                          <td className={styles.mono}>{k.keyPrefix}…</td>
                          <td className={styles.numCol}>{k.rpmLimit ?? "Default"}</td>
                          <td className={styles.mono}>{k.status}</td>
                          <td className={styles.mono}>
                            {!k.lastUsedKnown
                              ? "Unknown"
                              : k.lastUsedAtIso
                                ? k.lastUsedAtIso.slice(0, 19).replace("T", " ")
                                : "Never used"}
                          </td>
                          {detail.permissions.canManageKeys ? (
                            <td className={styles.numCol}>
                              {k.status === "active" ? (
                                <VeyraButton label="Revoke" variant="quiet" onClick={() => setConfirmRevoke(k)} />
                              ) : "—"}
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <ul className={styles.mobileList} aria-label="API keys">
                  {detail.keys.map((k) => (
                    <li key={k.id} className={styles.mobileRow}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <strong>{k.label}</strong>
                        <span className={styles.mono}>{k.status}</span>
                      </div>
                      <details>
                        <summary className={styles.mobileSummary}>Key details</summary>
                        <dl className={styles.mobileDetailGrid}>
                          <dt>Prefix</dt>
                          <dd>{k.keyPrefix}…</dd>
                          <dt>RPM</dt>
                          <dd>{k.rpmLimit ?? "Default"}</dd>
                          <dt>Last used</dt>
                          <dd>{k.lastUsedAtIso ?? "Never used"}</dd>
                        </dl>
                        {detail.permissions.canManageKeys && k.status === "active" ? (
                          <div style={{ marginTop: 8 }}>
                            <VeyraButton label="Revoke" variant="secondary" onClick={() => setConfirmRevoke(k)} />
                          </div>
                        ) : null}
                      </details>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          <hr className={styles.rule} />
          <h2 className={styles.sectionTitle} style={{ marginBottom: 12 }}>Change history</h2>
          {detail.audit.length === 0 ? (
            <div className={styles.panel}>No administrative changes recorded yet.</div>
          ) : (
            <ul className={styles.auditList}>
              {detail.audit.map((a) => (
                <li key={a.id} className={styles.auditRow}>
                  <div>{a.summary}</div>
                  <div className={styles.auditMeta}>
                    @{a.actorLogin} · {a.action} · {a.createdAtIso.slice(0, 19).replace("T", " ")} UTC
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className={styles.periodNote} style={{ marginTop: 24 }}>
          Aggregate-only viewer: API keys and change history are withheld.
        </p>
      )}
    </AppShell>
  );
}
