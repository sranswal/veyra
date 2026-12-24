import { useRef, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import type { WorkspaceSession } from "@veyra/contracts";
import { VeyraMark } from "@veyra/ui";
import type { SimulationPersonaOption } from "../data/repository.js";
import styles from "./AppShell.module.css";

interface AppShellProps {
  sectionLabel: string;
  modeBadge: string;
  updatedLabel?: string | null;
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  selectedTeamSlug?: string | null;
  onTeamChange?: (slug: string | null) => void;
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
  showSubnav?: boolean;
  children: ReactNode;
}

export function AppShell({
  sectionLabel,
  modeBadge,
  updatedLabel,
  session,
  personas,
  selectedTeamSlug,
  onTeamChange,
  onPersonaSelect,
  onLogout,
  showSubnav = false,
  children,
}: AppShellProps) {
  const location = useLocation();
  const menuRef = useRef<HTMLDetailsElement | null>(null);
  const closeMenu = () => {
    menuRef.current?.removeAttribute("open");
  };
  const isOverview =
    location.pathname === "/overview" || location.pathname === "/overview/";
  const isActivity =
    location.pathname === "/activity" ||
    location.pathname === "/" ||
    location.pathname.startsWith("/requests/");
  const isRoutes = location.pathname.startsWith("/routes");
  const isTeams = location.pathname.startsWith("/teams");
  const isPrompts =
    location.pathname.startsWith("/prompts") ||
    location.pathname.startsWith("/evals");
  const isSandbox = location.pathname.startsWith("/sandbox");

  return (
    <div className={styles.shell}>
      <a href="#main-content" className={styles.skipLink}>
        Skip to content
      </a>
      <header className={styles.header}>
        <div className={styles.topRow}>
          <div className={styles.brandGroup}>
            <Link
              to={session?.capabilities.canViewOverview ? "/overview" : "/"}
              className={styles.brandLink}
            >
              <VeyraMark size={24} />
              <span className={styles.wordmark}>Veyra</span>
            </Link>
            <span className={styles.slash} aria-hidden="true">
              /
            </span>
            {session && onTeamChange && session.capabilities.canViewAllTeams ? (
              <label className={styles.scopeSelectLabel}>
                <span className={styles.srOnly}>Workspace scope</span>
                <select
                  aria-label="Workspace scope"
                  className={styles.scopeSelect}
                  value={selectedTeamSlug ?? "all"}
                  onChange={(e) =>
                    onTeamChange(e.target.value === "all" ? null : e.target.value)
                  }
                >
                  <option value="all">All teams</option>
                  {session.teams.map((t) => (
                    <option key={t.id} value={t.slug}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className={styles.section}>{sectionLabel}</span>
            )}
          </div>

          <div className={styles.accountGroup}>
            <span
              className={`${styles.modeMeta} ${session?.isSimulated ? styles.modeSimulated : ""}`}
              data-testid="mode-indicator"
            >
              {modeBadge}
            </span>
            {session ? (
              <details
                ref={menuRef}
                className={styles.accountMenu}
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeMenu();
                }}
              >
                <summary className={styles.accountSummary}>
                  <span>{session.displayName}</span>
                </summary>
                <div className={styles.accountPopover}>
                  <div className={styles.accountInfo}>
                    <div className={styles.accountName}>{session.displayName}</div>
                    <div className={styles.accountMeta}>
                      @{session.login} · {session.role.replace(/_/g, " ")}
                    </div>
                  </div>
                  {personas && personas.length > 0 && onPersonaSelect ? (
                    <div className={styles.personaList} role="group" aria-label="Switch simulation role">
                      <div className={styles.personaHeading}>Switch role (simulation)</div>
                      {personas.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={styles.menuItem}
                          onClick={() => {
                            closeMenu();
                            onPersonaSelect(p.id);
                          }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {onLogout ? (
                    <button
                      type="button"
                      className={styles.menuItemDanger}
                      onClick={() => {
                        closeMenu();
                        onLogout();
                      }}
                    >
                      Sign out
                    </button>
                  ) : null}
                </div>
              </details>
            ) : null}
          </div>
        </div>

        {showSubnav ? (
          <nav className={styles.subRow} aria-label="Primary navigation">
            <div className={styles.tabGroup}>
              {session?.capabilities.canViewOverview ? (
                <Link
                  to="/overview"
                  className={`${styles.tabLink} ${isOverview ? styles.tabActive : ""}`}
                  aria-current={isOverview ? "page" : undefined}
                >
                  Overview
                </Link>
              ) : null}
              {!session || session.capabilities.canViewPrivateTraces ? (
                <Link
                  to="/activity"
                  className={`${styles.tabLink} ${isActivity ? styles.tabActive : ""}`}
                  aria-current={isActivity ? "page" : undefined}
                >
                  Activity
                </Link>
              ) : null}
              {session?.capabilities.canViewPrivateTraces ? (
                <Link
                  to="/routes"
                  className={`${styles.tabLink} ${isRoutes ? styles.tabActive : ""}`}
                  aria-current={isRoutes ? "page" : undefined}
                >
                  Routes
                </Link>
              ) : null}
              {session?.capabilities.canViewOverview ? (
                <Link
                  to="/teams"
                  className={`${styles.tabLink} ${isTeams ? styles.tabActive : ""}`}
                  aria-current={isTeams ? "page" : undefined}
                >
                  Teams
                </Link>
              ) : null}
              {session?.capabilities.canViewPrivateTraces ? (
                <Link
                  to="/prompts"
                  className={`${styles.tabLink} ${isPrompts ? styles.tabActive : ""}`}
                  aria-current={isPrompts ? "page" : undefined}
                >
                  Prompts
                </Link>
              ) : null}
              <Link
                to="/sandbox"
                className={`${styles.tabLink} ${isSandbox ? styles.tabActive : ""}`}
                aria-current={isSandbox ? "page" : undefined}
              >
                Sandbox
              </Link>
            </div>
            {updatedLabel ? (
              <span className={styles.updatedMeta}>{updatedLabel}</span>
            ) : null}
          </nav>
        ) : null}
      </header>
      <main id="main-content" className={styles.main} tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
