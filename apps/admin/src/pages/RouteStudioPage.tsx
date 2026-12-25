import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type {
  RouteCandidateDecision,
  RouteDeploymentConfig,
  RoutePreviewProfile,
  RoutingPolicyId,
  WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  ApiAccessError,
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import { ChaosPlaygroundPanel } from "./ChaosPlaygroundPanel.js";
import { CachePolicyPanel } from "./CachePolicyPanel.js";
import { PrivacyLensPanel } from "./PrivacyLensPanel.js";
import styles from "./RouteStudioPage.module.css";

interface RouteStudioPageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

const POLICIES: ReadonlyArray<{ id: RoutingPolicyId; label: string }> = [
  { id: "default", label: "Configured order" },
  { id: "cheapest", label: "Cheapest (rate revision)" },
  { id: "fastest", label: "Fastest (healthy TTFT)" },
  { id: "best_quality", label: "Best quality (approved eval)" },
];

function DecisionList({ decisions }: { decisions: readonly RouteCandidateDecision[] }) {
  if (decisions.length === 0) {
    return <p className={styles.muted}>No deployments available for this request profile.</p>;
  }
  return (
    <div className={styles.decisionSection}>
      {decisions.map((d) => (
        <div key={`${d.provider}:${d.model}`} className={styles.decisionBlock}>
          <div className={styles.decisionHead}>
            <span className={styles.decisionTitle}>
              {d.provider}:{d.model}
            </span>
            <span
              className={
                d.status === "winner"
                  ? styles.statusWinner
                  : d.status === "backup"
                    ? styles.statusBackup
                    : styles.statusExcluded
              }
            >
              {d.status === "winner"
                ? "Winner"
                : d.status === "backup"
                  ? "Backup"
                  : "Excluded"}
            </span>
          </div>
          <p className={styles.evidenceLine}>{d.reasonText}</p>
          <p className={styles.evidenceMeta}>
            {d.evidenceSource}
            {d.evidenceMissing ? " · missing evidence" : ""}
            {d.evidenceStale ? " · stale" : ""}
          </p>
        </div>
      ))}
    </div>
  );
}

export function RouteStudioPage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: RouteStudioPageProps) {
  const { team = "", route = "default" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();

  const activeTab =
    searchParams.get("tab") === "chaos"
      ? "chaos"
      : searchParams.get("tab") === "privacy"
        ? "privacy"
        : "routing";

  const [draftState, setDraftState] = useState<{
    scopeKey: string;
    baseVersion: number;
    policy: RoutingPolicyId;
    deployments: RouteDeploymentConfig[];
  } | null>(null);

  const [profile, setProfile] = useState<RoutePreviewProfile>({
    model: "auto",
    requiresStream: true,
    requiresTools: false,
    estimatedPromptTokens: 250,
    estimatedCompletionTokens: 150,
  });

  const [showPublishDiff, setShowPublishDiff] = useState(false);
  const [changeSummary, setChangeSummary] = useState("");
  const [publishBusy, setPublishBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [privacyWindow] = useState(() => {
    const toMs = Date.now();
    return {
      from: new Date(toMs - 60 * 60 * 1000).toISOString(),
      to: new Date(toMs + 60 * 1000).toISOString(),
    };
  });

  useEffect(() => {
    document.title = `Veyra · ${team}/${route}`;
  }, [team, route]);

  const scopeKey = `${team}:${route}:${session?.userId ?? "anon"}`;

  const detailQuery = useQuery({
    queryKey: ["route-detail", team, route, session?.userId ?? "anon"],
    enabled: Boolean(
      repository.getRouteDetail && team && session?.capabilities.canViewPrivateTraces,
    ),
    queryFn: ({ signal }) => {
      if (!repository.getRouteDetail) {
        throw new Error("Route studio API is not configured.");
      }
      return repository.getRouteDetail(team, route, signal);
    },
    retry: false,
  });

  const detail = detailQuery.data ?? null;

  const activePolicy = detail?.activeRevision.policy ?? "default";
  const activeDeployments = useMemo(
    () => detail?.activeRevision.deployments ?? [],
    [detail?.activeRevision.deployments],
  );
  const activeVersion = detail?.activeRevision.version ?? 1;

  const effectiveDraft = useMemo(() => {
    if (draftState && draftState.scopeKey === scopeKey) return draftState;
    return {
      scopeKey,
      baseVersion: activeVersion,
      policy: activePolicy,
      deployments: activeDeployments.map((d) => ({ ...d })),
    };
  }, [draftState, scopeKey, activeVersion, activePolicy, activeDeployments]);

  const isDirty = useMemo(() => {
    if (!detail) return false;
    if (effectiveDraft.policy !== detail.activeRevision.policy) return true;
    const a = detail.activeRevision.deployments
      .map((d) => `${d.provider}:${d.model}:${d.enabled !== false}`)
      .join("|");
    const b = effectiveDraft.deployments
      .map((d) => `${d.provider}:${d.model}:${d.enabled !== false}`)
      .join("|");
    return a !== b;
  }, [detail, effectiveDraft]);

  const previewQuery = useQuery({
    queryKey: [
      "route-preview",
      team,
      route,
      effectiveDraft.policy,
      effectiveDraft.deployments,
      profile,
    ],
    enabled: Boolean(repository.previewRoute && detail),
    queryFn: ({ signal }) => {
      if (!repository.previewRoute) {
        throw new Error("Route preview API is not configured.");
      }
      return repository.previewRoute(
        team,
        route,
        {
          policy: effectiveDraft.policy,
          deployments: effectiveDraft.deployments,
          profile,
        },
        signal,
      );
    },
    placeholderData: (prev) => prev,
    retry: false,
  });

  const modeBadge =
    detail?.isSimulated || session?.isSimulated
      ? `${session?.environment ?? "Sandbox"} · Simulation`
      : repository.mode === "live"
        ? `${session?.environment ?? "Local"} · Live`
        : "API not configured";

  const setTab = (tab: "routing" | "chaos" | "privacy") => {
    const next = new URLSearchParams(searchParams);
    if (tab === "routing") next.delete("tab");
    else next.set("tab", tab);
    setSearchParams(next, { replace: false });
  };

  const updateDraft = (
    updater: (cur: { policy: RoutingPolicyId; deployments: RouteDeploymentConfig[] }) => {
      policy: RoutingPolicyId;
      deployments: RouteDeploymentConfig[];
    },
  ) => {
    const updated = updater({
      policy: effectiveDraft.policy,
      deployments: effectiveDraft.deployments.map((d) => ({ ...d })),
    });
    setDraftState({
      scopeKey,
      baseVersion: effectiveDraft.baseVersion,
      policy: updated.policy,
      deployments: updated.deployments.map((d, idx) => ({ ...d, priority: idx })),
    });
  };

  const moveDeployment = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= effectiveDraft.deployments.length) return;
    updateDraft((cur) => {
      const list = [...cur.deployments];
      const [item] = list.splice(idx, 1);
      if (item) list.splice(target, 0, item);
      return { ...cur, deployments: list };
    });
  };

  const toggleDeployment = (idx: number) => {
    updateDraft((cur) => {
      const list = cur.deployments.map((d, i) =>
        i === idx ? { ...d, enabled: d.enabled === false } : d,
      );
      return { ...cur, deployments: list };
    });
  };

  const handlePublish = async () => {
    if (!repository.publishRoute || !detail) return;
    setPublishBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const published = await repository.publishRoute(team, route, {
        expectedVersion: effectiveDraft.baseVersion,
        policy: effectiveDraft.policy,
        deployments: effectiveDraft.deployments,
        ...(changeSummary.trim() ? { changeSummary: changeSummary.trim() } : {}),
      });
      setDraftState(null);
      setChangeSummary("");
      setShowPublishDiff(false);
      setActionSuccess(
        `Published immutable revision v${published.version} (${published.policy}). Next gateway request picks it up immediately.`,
      );
      await queryClient.invalidateQueries({ queryKey: ["route-detail", team, route] });
      await queryClient.invalidateQueries({ queryKey: ["route-preview", team, route] });
    } catch (err) {
      // Preserve draft state strictly on 409 conflict or validation error!
      setActionError(err instanceof Error ? err.message : "Publish failed.");
    } finally {
      setPublishBusy(false);
    }
  };

  const handleRollback = async (targetVersion: number) => {
    if (!repository.rollbackRoute || !detail) return;
    setPublishBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const rolled = await repository.rollbackRoute(team, route, {
        expectedVersion: detail.activeRevision.version,
        targetVersion,
      });
      setDraftState(null);
      setActionSuccess(
        `Rolled back to v${targetVersion} — created new immutable active revision v${rolled.version}.`,
      );
      await queryClient.invalidateQueries({ queryKey: ["route-detail", team, route] });
      await queryClient.invalidateQueries({ queryKey: ["route-preview", team, route] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Rollback failed.");
    } finally {
      setPublishBusy(false);
    }
  };

  if (
    (session && !session.capabilities.canViewPrivateTraces) ||
    (detailQuery.error instanceof ApiAccessError && detailQuery.error.status === 403)
  ) {
    return (
      <AppShell
        sectionLabel="Routes"
        modeBadge={modeBadge}
        session={session ?? null}
        {...(personas ? { personas } : {})}
        {...(onPersonaSelect ? { onPersonaSelect } : {})}
        {...(onLogout ? { onLogout } : {})}
        showSubnav={Boolean(session?.capabilities.canViewOverview)}
      >
        <section className={styles.stateBox} role="alert">
          <h1 className={styles.stateTitle}>Route access restricted</h1>
          <p className={styles.stateBody}>
            You do not have permission to inspect or modify this team&apos;s route.
          </p>
        </section>
      </AppShell>
    );
  }

  return (
    <AppShell
      sectionLabel={`${team} / ${route}`}
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <div>
          <Link to="/routes" className={styles.backLink}>
            ← All routes
          </Link>
          <h1 className={styles.title}>
            {detail?.team.name ?? team} · {route}
          </h1>
          <div className={styles.metaRow}>
            <span className={styles.metaBadge}>
              {detail?.team.environment ?? session?.environment ?? "local"}
            </span>
            <span>Active revision v{detail?.activeRevision.version ?? "—"}</span>
            {effectiveDraft.baseVersion !== activeVersion ? (
              <span style={{ color: "var(--veyra-failure)", fontWeight: 600 }}>
                Draft based on stale v{effectiveDraft.baseVersion}
              </span>
            ) : null}
            <span>
              {detail?.permissions.canPublish ? "Owner / operator" : "Read-only inspect"}
            </span>
          </div>
        </div>
        <div className={styles.modeTabs} role="tablist" aria-label="Route workspace views">
          <VeyraButton
            label="Routing Studio"
            variant={activeTab === "routing" ? "active" : "secondary"}
            isPressed={activeTab === "routing"}
            onClick={() => setTab("routing")}
          />
          <VeyraButton
            label="Test failure"
            variant={activeTab === "chaos" ? "active" : "secondary"}
            isPressed={activeTab === "chaos"}
            onClick={() => setTab("chaos")}
          />
          <VeyraButton
            label="Privacy"
            variant={activeTab === "privacy" ? "active" : "secondary"}
            isPressed={activeTab === "privacy"}
            onClick={() => setTab("privacy")}
          />
        </div>
      </div>

      <hr className={styles.rule} />

      {detailQuery.isLoading ? (
        <p className={styles.muted}>Loading route studio…</p>
      ) : detailQuery.isError || !detail ? (
        <div className={styles.errorBanner} role="alert">
          <span>
            {detailQuery.error instanceof Error
              ? detailQuery.error.message
              : "Could not load route details."}
          </span>
        </div>
      ) : activeTab === "chaos" ? (
        <ChaosPlaygroundPanel
          repository={repository}
          teamSlug={team}
          routeKey={route}
          draftPolicy={effectiveDraft.policy}
          draftDeployments={effectiveDraft.deployments}
          profile={profile}
          enabled={detail.chaosEnabled}
        />
      ) : activeTab === "privacy" ? (
        <PrivacyLensPanel
          repository={repository}
          teamSlug={team}
          routeKey={route}
          fromIso={privacyWindow.from}
          toIso={privacyWindow.to}
        />
      ) : (
        <>
          <CachePolicyPanel teamSlug={team} routeKey={route} />
          <div className={styles.studioGrid} style={{ marginTop: "20px" }}>
            {/* LEFT (3): Policy & ordered approved deployments */}
            <section className={styles.panel} aria-labelledby="policy-editor-heading">
              <h2 id="policy-editor-heading" className={styles.panelTitle}>
                Policy & deployment order
              </h2>
              <p className={styles.panelSub}>
                Approved deployments only. Changes preview immediately without saving or
                making paid inference calls.
              </p>

              <div className={styles.fieldRow}>
                <label className={styles.label}>
                  Routing policy
                  <select
                    className={styles.select}
                    value={effectiveDraft.policy}
                    onChange={(e) =>
                      updateDraft((cur) => ({
                        ...cur,
                        policy: e.target.value as RoutingPolicyId,
                      }))
                    }
                    aria-label="Routing policy"
                  >
                    {POLICIES.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.label}>
                  Preview model
                  <input
                    className={styles.input}
                    type="text"
                    value={profile.model}
                    onChange={(e) =>
                      setProfile((p) => ({ ...p, model: e.target.value || "auto" }))
                    }
                    aria-label="Preview requested model"
                  />
                </label>
              </div>

              <div className={styles.fieldRow}>
                <label className={styles.label}>
                  Est. prompt tokens
                  <input
                    className={styles.input}
                    type="number"
                    min={1}
                    max={32000}
                    value={profile.estimatedPromptTokens}
                    onChange={(e) =>
                      setProfile((p) => ({
                        ...p,
                        estimatedPromptTokens: Math.max(1, Number(e.target.value) || 250),
                      }))
                    }
                  />
                </label>
                <label className={styles.label}>
                  Est. completion tokens
                  <input
                    className={styles.input}
                    type="number"
                    min={1}
                    max={8192}
                    value={profile.estimatedCompletionTokens}
                    onChange={(e) =>
                      setProfile((p) => ({
                        ...p,
                        estimatedCompletionTokens: Math.max(1, Number(e.target.value) || 150),
                      }))
                    }
                  />
                </label>
              </div>

              <div className={styles.checkRow}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={profile.requiresStream}
                    onChange={(e) =>
                      setProfile((p) => ({ ...p, requiresStream: e.target.checked }))
                    }
                  />
                  Requires streaming
                </label>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={profile.requiresTools}
                    onChange={(e) =>
                      setProfile((p) => ({ ...p, requiresTools: e.target.checked }))
                    }
                  />
                  Requires tool calling
                </label>
              </div>

              <ol className={styles.deployList} aria-label="Ordered approved deployments">
                {effectiveDraft.deployments.map((d, idx) => (
                  <li key={`${d.provider}:${d.model}`} className={styles.deployItem}>
                    <div className={styles.deployMain}>
                      <div className={styles.deployName}>
                        {idx + 1}. {d.provider}:{d.model}
                      </div>
                      <div className={styles.deployMeta}>
                        {d.enabled === false ? "Disabled" : "Enabled"} ·{" "}
                        {d.capabilities?.tools === false ? "No tools" : "Tools ok"} ·{" "}
                        {d.capabilities?.stream === false ? "No stream" : "Stream ok"}
                      </div>
                    </div>
                    <div className={styles.deployActions}>
                      <VeyraButton
                        label="Move up"
                        variant="quiet"
                        isDisabled={idx === 0}
                        onClick={() => moveDeployment(idx, -1)}
                      />
                      <VeyraButton
                        label="Move down"
                        variant="quiet"
                        isDisabled={idx === effectiveDraft.deployments.length - 1}
                        onClick={() => moveDeployment(idx, 1)}
                      />
                      <VeyraButton
                        label={d.enabled === false ? "Enable" : "Disable"}
                        variant="secondary"
                        onClick={() => toggleDeployment(idx)}
                      />
                    </div>
                  </li>
                ))}
              </ol>

              {actionError ? (
                <div className={styles.errorBanner} role="alert">
                  <span>{actionError}</span>
                  <VeyraButton
                    label="Refresh active revision"
                    variant="secondary"
                    onClick={() => void detailQuery.refetch()}
                  />
                </div>
              ) : null}
              {actionSuccess ? (
                <div className={styles.successBanner} role="status">
                  {actionSuccess}
                </div>
              ) : null}

              {detail.permissions.canPublish ? (
                showPublishDiff ? (
                  <div className={styles.diffPanel} data-testid="publish-diff-panel">
                    <h3 className={styles.panelTitle} style={{ fontSize: "15px" }}>
                      Review change before publishing
                    </h3>
                    <p className={styles.evidenceLine}>
                      Active v{detail.activeRevision.version}: policy{" "}
                      <code>{detail.activeRevision.policy}</code> → Draft: policy{" "}
                      <code>{effectiveDraft.policy}</code>
                    </p>
                    <p className={styles.evidenceMeta}>
                      Order:{" "}
                      {effectiveDraft.deployments
                        .filter((d) => d.enabled !== false)
                        .map((d) => `${d.provider}:${d.model}`)
                        .join(" → ") || "none enabled"}
                    </p>
                    <label className={styles.label} style={{ marginTop: "12px" }}>
                      Change note (optional)
                      <input
                        className={styles.input}
                        type="text"
                        value={changeSummary}
                        onChange={(e) => setChangeSummary(e.target.value)}
                        placeholder="Why this routing change is safe"
                      />
                    </label>
                    <div className={styles.btnRow}>
                      <VeyraButton
                        label={publishBusy ? "Publishing…" : "Confirm publish"}
                        variant="primary"
                        isDisabled={publishBusy}
                        onClick={() => void handlePublish()}
                      />
                      <VeyraButton
                        label="Cancel"
                        variant="secondary"
                        onClick={() => setShowPublishDiff(false)}
                      />
                    </div>
                  </div>
                ) : (
                  <div className={styles.btnRow}>
                    <VeyraButton
                      label="Review & publish"
                      variant="primary"
                      isDisabled={!isDirty}
                      onClick={() => setShowPublishDiff(true)}
                    />
                    {isDirty ? (
                      <VeyraButton
                        label="Discard draft"
                        variant="secondary"
                        onClick={() => {
                          setDraftState(null);
                          setActionError(null);
                        }}
                      />
                    ) : null}
                  </div>
                )
              ) : (
                <p className={styles.panelSub}>
                  Read-only access: engineers may inspect and preview drafts, while team
                  owners or platform operators publish revisions.
                </p>
              )}
            </section>

            {/* RIGHT (2): "Why this provider?" preview stacks directly below controls on phones */}
            <aside className={styles.panel} aria-labelledby="why-provider-heading">
              <h2 id="why-provider-heading" className={styles.panelTitle}>
                Why this provider?
              </h2>
              <p className={styles.panelSub}>
                Shared planner preview (read-only — no inference, quota, or breaker probes).
                {previewQuery.data
                  ? ` Observed ${new Date(previewQuery.data.observedAtIso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })} IST.`
                  : ""}
              </p>

              {previewQuery.data ? (
                <>
                  {previewQuery.data.draftPlan.explicitModelOverridesPolicy ? (
                    <div className={styles.noteBox}>
                      Explicit requested model <code>{profile.model}</code> supersedes policy ordering.
                    </div>
                  ) : null}

                  {previewQuery.data.draftPlan.coldStart ? (
                    <div className={styles.noteBox}>
                      <strong>Using configured order</strong> — insufficient{" "}
                      {previewQuery.data.draftPlan.policy} evidence across eligible candidates.
                    </div>
                  ) : null}

                  <div className={styles.compareStrip}>
                    <strong>Active v{previewQuery.data.activeVersion}:</strong>{" "}
                    {previewQuery.data.activePlan.reason}
                    <br />
                    <strong>Draft:</strong> {previewQuery.data.draftPlan.reason}
                  </div>

                  <DecisionList decisions={previewQuery.data.draftPlan.decisions} />
                </>
              ) : (
                <p className={styles.muted}>Computing preview…</p>
              )}
            </aside>
          </div>

          <section
            className={styles.panel}
            aria-labelledby="revisions-heading"
            style={{ marginTop: "24px" }}
          >
            <h2 id="revisions-heading" className={styles.panelTitle}>
              Immutable revision history
            </h2>
            <p className={styles.panelSub}>
              Rollback creates a new immutable revision copied from a historical snapshot.
            </p>
            <div className={styles.tablePaper}>
              <table className={`${styles.table} ${styles.historyTable}`}>
                <thead>
                  <tr>
                    <th scope="col">Rev</th>
                    <th scope="col">Policy</th>
                    <th scope="col">Primary</th>
                    <th scope="col">Note</th>
                    <th scope="col" className={styles.numCol}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.revisions.map((rev) => (
                    <tr key={rev.id}>
                      <td className={styles.mono}>
                        v{rev.version}
                        {rev.isActive ? " (active)" : ""}
                      </td>
                      <td className={styles.mono}>{rev.policy}</td>
                      <td className={styles.mono}>
                        {rev.defaultProvider}:{rev.defaultModel}
                      </td>
                      <td className={styles.noteCol}>
                        {rev.changeSummary ?? "—"}
                        {rev.publishedByLogin ? ` · @${rev.publishedByLogin}` : ""}
                      </td>
                      <td className={styles.numCol}>
                        {!rev.isActive && detail.permissions.canPublish ? (
                          <VeyraButton
                            label={`Roll back to v${rev.version}`}
                            variant="quiet"
                            isDisabled={publishBusy}
                            onClick={() => void handleRollback(rev.version)}
                          />
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </AppShell>
  );
}
