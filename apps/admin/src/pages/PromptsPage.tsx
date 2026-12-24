import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { PromptRecord, WorkspaceSession } from "@veyra/contracts";
import { AppShell } from "../components/AppShell.js";
import type { SimulationPersonaOption } from "../data/repository.js";
import styles from "./PromptsPage.module.css";

interface PromptsPageProps {
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

export function PromptsPage({
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: PromptsPageProps) {
  const [prompts, setPrompts] = useState<PromptRecord[]>([]);
  const [isSimulated, setIsSimulated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Veyra · Prompts";
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/prompts", {
          credentials: "include",
          signal: ctrl.signal,
        });
        if (!res.ok) {
          throw new Error(
            res.status === 401
              ? "Sign in with a team member or operator account to view prompts."
              : `Prompts API returned HTTP ${res.status}.`,
          );
        }
        const data = (await res.json()) as {
          prompts?: PromptRecord[];
          isSimulated?: boolean;
        };
        if (!ctrl.signal.aborted) {
          setPrompts(data.prompts ?? []);
          setIsSimulated(Boolean(data.isSimulated));
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setErrorMsg(err instanceof Error ? err.message : "Failed to load prompts.");
        }
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [session?.userId]);

  const modeBadge = isSimulated || session?.isSimulated ? "Simulation" : "Live";

  return (
    <AppShell
      sectionLabel="Prompts"
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.headerRow}>
        <div>
          <span className={styles.simBadge}>
            {isSimulated ? "Simulated prompt & eval registry" : "Prompt registry"}
          </span>
          <h1 className={styles.title} style={{ marginTop: "8px" }}>
            Prompt registry &amp; evaluations
          </h1>
          <p className={styles.subtitle}>
            Version system prompts immutably, run paired evaluations across models before
            release, and promote only verified candidates.
          </p>
        </div>
      </div>

      <hr className={styles.rule} />

      {errorMsg ? (
        <div className={styles.bannerFail} role="alert">
          {errorMsg}
        </div>
      ) : null}

      {loading ? (
        <p className={styles.empty}>Loading prompt registry…</p>
      ) : prompts.length === 0 ? (
        <p className={styles.empty}>
          No prompts available for your authorized teams. Start the Milestone 06 simulation
          with <span className={styles.mono}>pnpm sim:06 --serve</span>.
        </p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Prompt</th>
                <th>Team</th>
                <th>Environment</th>
                <th>Active version</th>
                <th>Latest version</th>
                <th>Draft</th>
                <th>Revision</th>
              </tr>
            </thead>
            <tbody>
              {prompts.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link
                      to={`/prompts/${encodeURIComponent(p.teamSlug)}/${encodeURIComponent(p.name)}`}
                      className={styles.link}
                    >
                      {p.name}
                    </Link>
                    <div style={{ fontSize: "12px", color: "var(--veyra-secondary)", marginTop: "2px" }}>
                      {p.description}
                    </div>
                  </td>
                  <td>{p.teamName}</td>
                  <td>
                    <span className={styles.badgeMuted}>{p.environment}</span>
                  </td>
                  <td className={styles.mono}>
                    {p.activeVersion !== null ? `v${p.activeVersion}` : "Unset"}
                  </td>
                  <td className={styles.mono}>v{p.latestVersion}</td>
                  <td>
                    {p.draft ? (
                      <span className={styles.badgeWarn}>Unpublished draft</span>
                    ) : (
                      <span className={styles.badgeOk}>Clean</span>
                    )}
                  </td>
                  <td className={styles.mono}>r{p.revision}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AppShell>
  );
}
