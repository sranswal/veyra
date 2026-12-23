import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import { VeyraMark } from "@veyra/ui";
import styles from "./AppShell.module.css";

interface AppShellProps {
  sectionLabel: string;
  modeBadge: string;
  children: ReactNode;
}

export function AppShell({ sectionLabel, modeBadge, children }: AppShellProps) {
  return (
    <div className={styles.shell}>
      <a href="#main-content" className={styles.skipLink}>
        Skip to content
      </a>
      <header className={styles.header}>
        <nav className={styles.nav} aria-label="Primary navigation">
          <div className={styles.brandGroup}>
            <Link to="/" className={styles.brandLink}>
              <VeyraMark size={24} />
              <span className={styles.wordmark}>Veyra</span>
            </Link>
            <span className={styles.slash} aria-hidden="true">
              /
            </span>
            <span className={styles.section}>{sectionLabel}</span>
          </div>
          <span className={styles.modeMeta} data-testid="mode-indicator">
            {modeBadge}
          </span>
        </nav>
      </header>
      <main id="main-content" className={styles.main} tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
