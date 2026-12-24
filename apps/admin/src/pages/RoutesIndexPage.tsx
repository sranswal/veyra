import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { WorkspaceSession } from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import {
  ApiAccessError,
  type ActivityRepository,
  type SimulationPersonaOption,
} from "../data/repository.js";
import styles from "./RouteStudioPage.module.css";

interface RoutesIndexPageProps {
  repository: ActivityRepository;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

export function RoutesIndexPage({
  repository,
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: RoutesIndexPageProps) {
  useEffect(() => {
    document.title = "Veyra · Routes";
  }, []);

  const canAccess = Boolean(
    repository.getRoutes && session?.capabilities.canViewPrivateTraces,
  );

  const query = useQuery({
    queryKey: ["routes-index", repository.mode, session?.userId ?? "anon"],
    enabled: canAccess,
    queryFn: ({ signal }) => {
      if (!repository.getRoutes) throw new Error("Routes API is not configured.");
      return repository.getRoutes(signal);
    },
    retry: false,
  });

  const modeBadge =
    query.data?.isSimulated || session?.isSimulated
      ? `${session?.environment ?? "Sandbox"} · Simulation`
      : repository.mode === "live"
        ? `${session?.environment ?? "Local"} · Live`
        : "API not configured";

  if (!session && repository.mode === "live") {
    return (
      <AppShell sectionLabel="Routes" modeBadge={modeBadge} showSubnav={false}>
        <section className={styles.stateBox}>
          <h1 className={styles.stateTitle}>Sign in to inspect routes</h1>
          <p className={styles.stateBody}>
            Choose a local simulation role or sign in to view authorized team routes.
          </p>
          {personas && personas.length > 0 && onPersonaSelect ? (
            <div className={styles.btnRow}>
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

  if (
    (session && !session.capabilities.canViewPrivateTraces) ||
    (query.error instanceof ApiAccessError && query.error.status === 403)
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
            Aggregate-only and unassigned accounts cannot inspect route policies,
            provider previews, or privacy guardrails.
          </p>
        </section>
      </AppShell>
    );
  }

  const routes = query.data?.routes ?? [];

  return (
    <AppShell
      sectionLabel="Routes"
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <div>
          <h1 className={styles.title}>Routes</h1>
          <p className={styles.subtitle}>
            Select an explicit team and route to inspect policy evidence, test failures
            in isolation, or review privacy guardrails.
          </p>
        </div>
      </div>

      <hr className={styles.rule} />

      {query.isError ? (
        <div className={styles.errorBanner} role="alert">
          <span>{query.error instanceof Error ? query.error.message : "Could not load routes."}</span>
          <VeyraButton label="Retry" variant="secondary" onClick={() => void query.refetch()} />
        </div>
      ) : query.isLoading ? (
        <p className={styles.muted}>Loading authorized routes…</p>
      ) : routes.length === 0 ? (
        <div className={styles.stateBox}>
          <h2 className={styles.stateTitle}>No routes assigned</h2>
          <p className={styles.stateBody}>
            No active route snapshots are configured for your authorized teams.
          </p>
        </div>
      ) : (
        <div className={styles.tablePaper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Team</th>
                <th scope="col">Route</th>
                <th scope="col">Policy</th>
                <th scope="col">Primary</th>
                <th scope="col" className={styles.numCol}>Revision</th>
                <th scope="col" className={styles.numCol}>Access</th>
              </tr>
            </thead>
            <tbody>
              {routes.map((r) => (
                <tr key={`${r.teamId}:${r.routeKey}`}>
                  <td className={styles.wrapCell}>{r.teamName}</td>
                  <td>
                    <Link
                      to={`/routes/${encodeURIComponent(r.teamSlug)}/${encodeURIComponent(r.routeKey)}`}
                      className={styles.routeLink}
                    >
                      {r.routeKey}
                    </Link>
                  </td>
                  <td className={styles.mono}>{r.policy}</td>
                  <td className={styles.mono}>
                    {r.defaultProvider}:{r.defaultModel}
                  </td>
                  <td className={styles.numCol}>v{r.activeVersion}</td>
                  <td className={styles.numCol}>
                    {r.canPublish ? "Publish" : "Inspect"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AppShell>
  );
}
