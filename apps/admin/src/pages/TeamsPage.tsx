import { useEffect, useState, type SyntheticEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  formatInrFromMicro,
  formatInteger,
  type BudgetHealthState,
  type WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import styles from "./TeamsPage.module.css";

interface TeamsPageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

function formatBudgetState(state: BudgetHealthState): string {
  switch (state) {
    case "ok":
      return "Within cap";
    case "zero":
      return "Zero cap";
    case "exhausted":
      return "Exhausted";
    case "overage":
      return "Overage";
    case "uncapped":
      return "Uncapped";
    case "unavailable":
      return "Unavailable";
  }
}

export function TeamsPage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: TeamsPageProps) {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showCreate, setShowCreate] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [ownerLogin, setOwnerLogin] = useState("");
  const [budgetInr, setBudgetInr] = useState("10");
  const [ceilingInr, setCeilingInr] = useState("50");

  const search = searchParams.get("q") ?? "";
  const sort = (searchParams.get("sort") as "spend" | "name" | "keys" | null) ?? "spend";
  const pageRaw = Number(searchParams.get("page") ?? "1");
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;

  const canFetch = repository.getTeams !== undefined;

  const query = useQuery({
    queryKey: ["teams", repository.mode, session?.userId ?? "anon", search, sort, page],
    enabled: canFetch && (!session || session.capabilities.canViewOverview),
    queryFn: ({ signal }) => {
      if (!repository.getTeams) throw new Error("Teams API unavailable.");
      return repository.getTeams({ search, sort, page, pageSize: 10, signal });
    },
    retry: false,
  });

  useEffect(() => {
    document.title = "Veyra · Teams";
  }, []);

  const data = query.data ?? null;
  const totalPages = Math.max(1, Math.ceil((data?.totalCount ?? 0) / 10));
  const modeBadge = data?.isSimulated
    ? `${session?.environment ?? "Sandbox"} · Simulation`
    : repository.mode === "live"
      ? `${session?.environment ?? "Local"} · Live`
      : "API not configured";

  const handleCreate = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!repository.createTeam) return;
    setCreateError(null);
    setSubmitting(true);
    try {
      const budgetMicroInr =
        budgetInr.trim() === "" ? null : Math.round(Number(budgetInr) * 1_000_000);
      const ceilingMicroInr =
        ceilingInr.trim() === "" ? null : Math.round(Number(ceilingInr) * 1_000_000);
      await repository.createTeam({
        slug: slug.trim().toLowerCase(),
        name: name.trim(),
        ownerLogin: ownerLogin.trim(),
        budgetMicroInr: budgetMicroInr !== null && Number.isFinite(budgetMicroInr) ? budgetMicroInr : null,
        ceilingMicroInr: ceilingMicroInr !== null && Number.isFinite(ceilingMicroInr) ? ceilingMicroInr : null,
      });
      setSlug("");
      setName("");
      setOwnerLogin("");
      setShowCreate(false);
      await queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "Could not create team.");
    } finally {
      setSubmitting(false);
    }
  };

  if (session && !session.capabilities.canViewOverview) {
    return (
      <AppShell
        sectionLabel="Teams"
        modeBadge={modeBadge}
        session={session}
        {...(personas ? { personas } : {})}
        {...(onPersonaSelect ? { onPersonaSelect } : {})}
        {...(onLogout ? { onLogout } : {})}
        showSubnav={false}
      >
        <section className={styles.stateBox} role="alert">
          <h1 className={styles.stateTitle}>Workspace access required</h1>
          <p className={styles.stateBody}>
            Your account does not have permission to view teams.
          </p>
        </section>
      </AppShell>
    );
  }

  return (
    <AppShell
      sectionLabel="Teams"
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <div>
          <h1 className={styles.title}>Teams</h1>
          <p className={styles.subtitle}>
            {data
              ? `Monthly billing period ${data.periodKey} (UTC) · ${formatInteger(data.totalCount)} authorized ${data.totalCount === 1 ? "team" : "teams"}`
              : "Team ownership, monthly limits, and API key counts."}
          </p>
        </div>
        {data?.canCreateTeam ? (
          <VeyraButton
            label={showCreate ? "Close form" : "Create team"}
            variant={showCreate ? "secondary" : "primary"}
            onClick={() => setShowCreate((v) => !v)}
          />
        ) : null}
      </div>

      <hr className={styles.rule} />

      {showCreate && data?.canCreateTeam ? (
        <form className={styles.formPanel} onSubmit={(e) => void handleCreate(e)}>
          <h2 className={styles.formTitle}>Create team (no implicit API key)</h2>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span>Slug (lowercase, hyphens)</span>
              <input
                required
                className={styles.fieldInput}
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="checkout-ops"
              />
            </label>
            <label className={styles.field}>
              <span>Team name</span>
              <input
                required
                className={styles.fieldInput}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Checkout Operations"
              />
            </label>
            <label className={styles.field}>
              <span>Assigned owner login</span>
              <input
                required
                className={styles.fieldInput}
                value={ownerLogin}
                onChange={(e) => setOwnerLogin(e.target.value)}
                placeholder="support-owner"
              />
            </label>
            <label className={styles.field}>
              <span>Operating INR limit (blank = uncapped)</span>
              <input
                className={styles.fieldInput}
                type="number"
                min="0"
                step="0.01"
                value={budgetInr}
                onChange={(e) => setBudgetInr(e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span>Platform ceiling INR (blank = uncapped)</span>
              <input
                className={styles.fieldInput}
                type="number"
                min="0"
                step="0.01"
                value={ceilingInr}
                onChange={(e) => setCeilingInr(e.target.value)}
              />
            </label>
          </div>
          {createError ? <p className={styles.formError} role="alert">{createError}</p> : null}
          <div className={styles.formActions}>
            <VeyraButton label={submitting ? "Creating" : "Create team"} variant="primary" type="submit" isDisabled={submitting} />
            <VeyraButton label="Cancel" variant="secondary" onClick={() => setShowCreate(false)} />
          </div>
        </form>
      ) : null}

      <div className={styles.toolbar}>
        <label>
          <span className={styles.srOnly}>Search teams</span>
          <input
            type="search"
            className={styles.searchInput}
            placeholder="Search name, slug, or owner"
            value={search}
            onChange={(e) => {
              const next = new URLSearchParams(searchParams);
              if (e.target.value) next.set("q", e.target.value);
              else next.delete("q");
              next.delete("page");
              setSearchParams(next, { replace: true });
            }}
          />
        </label>
        <label>
          <span className={styles.srOnly}>Sort teams</span>
          <select
            aria-label="Sort teams"
            className={styles.selectInput}
            value={sort}
            onChange={(e) => {
              const next = new URLSearchParams(searchParams);
              next.set("sort", e.target.value);
              next.delete("page");
              setSearchParams(next, { replace: true });
            }}
          >
            <option value="spend">Sort: Monthly settled spend</option>
            <option value="name">Sort: Name</option>
            <option value="keys">Sort: Active keys</option>
          </select>
        </label>
      </div>

      {data && data.teams.length > 0 ? (
        <>
          <div className={styles.tablePaper}>
            <div className={styles.tableWrapDesktop}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">Team</th>
                    <th scope="col">Owner</th>
                    <th scope="col">State</th>
                    <th scope="col" className={styles.numCol}>Active keys</th>
                    <th scope="col" className={styles.numCol}>Settled (month)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.teams.map((t) => {
                    const isBad = t.budgetState === "overage" || t.budgetState === "exhausted" || t.budgetState === "zero";
                    return (
                      <tr key={t.teamId}>
                        <td>
                          <Link to={`/teams/${encodeURIComponent(t.slug)}`} className={styles.teamLink}>
                            {t.name}
                          </Link>
                          {t.isEvalTeam ? (
                            <span className={styles.metaTag}>
                              Eval{t.expiresAtIso ? ` · expires ${t.expiresAtIso.slice(0, 10)}` : ""}
                            </span>
                          ) : null}
                        </td>
                        <td>{t.ownerLogin ? `@${t.ownerLogin}` : "Unassigned"}</td>
                        <td>
                          <span className={`${styles.stateText} ${isBad ? styles.stateBad : t.budgetState === "ok" ? styles.stateOk : ""}`}>
                            {formatBudgetState(t.budgetState)}
                          </span>
                        </td>
                        <td className={styles.numCol}>{formatInteger(t.activeKeyCount)}</td>
                        <td className={styles.numCol}>{formatInrFromMicro(t.settledMicroInr)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <ul className={styles.mobileList} aria-label="Team directory">
              {data.teams.map((t) => (
                <li key={t.teamId} className={styles.mobileRow}>
                  <div className={styles.mobileTop}>
                    <Link to={`/teams/${encodeURIComponent(t.slug)}`} className={styles.teamLink}>
                      {t.name}
                    </Link>
                    <span className={styles.numCol}>{formatInrFromMicro(t.settledMicroInr)}</span>
                  </div>
                  <div className={styles.mobileMeta}>
                    <span>{t.ownerLogin ? `@${t.ownerLogin}` : "No owner"}</span>
                    <span>{formatBudgetState(t.budgetState)}</span>
                    <span>{formatInteger(t.activeKeyCount)} keys</span>
                    {t.isEvalTeam ? <span>Eval team</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <div className={styles.paginationRow}>
            <span className={styles.paginationMeta}>
              Showing {(page - 1) * 10 + 1}–{Math.min(page * 10, data.totalCount)} of {data.totalCount} teams
            </span>
            {totalPages > 1 ? (
              <div className={styles.controls}>
                <VeyraButton
                  label="Previous"
                  variant="secondary"
                  isDisabled={page <= 1}
                  onClick={() => {
                    const next = new URLSearchParams(searchParams);
                    next.set("page", String(page - 1));
                    setSearchParams(next, { replace: false });
                  }}
                />
                <span className={styles.paginationMeta}>Page {page} / {totalPages}</span>
                <VeyraButton
                  label="Next"
                  variant="secondary"
                  isDisabled={page >= totalPages}
                  onClick={() => {
                    const next = new URLSearchParams(searchParams);
                    next.set("page", String(page + 1));
                    setSearchParams(next, { replace: false });
                  }}
                />
              </div>
            ) : null}
          </div>
        </>
      ) : query.isPending ? (
        <section className={styles.stateBox} aria-busy="true">
          <h2 className={styles.stateTitle}>Loading teams</h2>
        </section>
      ) : (
        <section className={styles.stateBox}>
          <h2 className={styles.stateTitle}>No matching teams</h2>
          <p className={styles.stateBody}>Adjust your search or contact a platform operator.</p>
        </section>
      )}
    </AppShell>
  );
}
