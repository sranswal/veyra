import { useEffect, useState } from "react";
import type { RouteCacheConfig } from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import styles from "./PromptsPage.module.css";

interface CachePolicyPanelProps {
  teamSlug: string;
  routeKey: string;
}

export function CachePolicyPanel({ teamSlug, routeKey }: CachePolicyPanelProps) {
  const [cfg, setCfg] = useState<RouteCacheConfig | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [threshold, setThreshold] = useState("0.88");
  const [ttl, setTtl] = useState("3600");
  const [kbRev, setKbRev] = useState("kb-v1");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch(
          `/api/teams/${encodeURIComponent(teamSlug)}/routes/${encodeURIComponent(routeKey)}/cache`,
          { credentials: "include", signal: ctrl.signal },
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          config: RouteCacheConfig;
          canManage: boolean;
        };
        if (!ctrl.signal.aborted) {
          setCfg(data.config);
          setCanManage(data.canManage);
          setEnabled(data.config.enabled);
          setThreshold(String(data.config.similarityThreshold));
          setTtl(String(data.config.ttlSeconds));
          setKbRev(data.config.knowledgeRevision);
        }
      } catch {
        // Optional panel when cache store is unconfigured.
      }
    })();
    return () => ctrl.abort();
  }, [teamSlug, routeKey]);

  if (!cfg) return null;

  const handleSave = async () => {
    setBusy(true);
    setNotice(null);
    setErrMsg(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(teamSlug)}/routes/${encodeURIComponent(routeKey)}/cache`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            enabled,
            similarityThreshold: Number(threshold),
            ttlSeconds: Number(ttl),
            knowledgeRevision: kbRev.trim() || "kb-v1",
            expectedRevision: cfg.revision,
          }),
        },
      );
      const body = (await res.json()) as {
        config?: RouteCacheConfig;
        error?: { message?: string };
      };
      if (!res.ok || !body.config) {
        throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      }
      setCfg(body.config);
      setNotice(`Saved cache policy revision r${body.config.revision}. Previous entries invalidated.`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "Failed to save cache policy.");
    } finally {
      setBusy(false);
    }
  };

  const handleInvalidate = async () => {
    setBusy(true);
    setNotice(null);
    setErrMsg(null);
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(teamSlug)}/routes/${encodeURIComponent(routeKey)}/cache/invalidate`,
        { method: "POST", credentials: "include" },
      );
      const body = (await res.json()) as { invalidatedCount?: number };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNotice(`Invalidated ${body.invalidatedCount ?? 0} cached FAQ entr${body.invalidatedCount === 1 ? "y" : "ies"}.`);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "Invalidation failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={styles.panel}
      style={{ marginTop: "24px" }}
      aria-labelledby="semantic-cache-heading"
    >
      <div className={styles.headerRow}>
        <div>
          <h2 id="semantic-cache-heading" className={styles.panelTitle}>
            Semantic cache policy (read-only FAQ)
          </h2>
          <p className={styles.subtitle}>
            Default off. Partitions by team, environment, route revision, prompt digest,
            knowledge revision, locale, and generation parameters. Bypasses PII, tools,
            schemas, multi-turn chats, evals, chaos, and order-specific questions.
          </p>
        </div>
        <span className={cfg.enabled ? styles.badgeOk : styles.badgeMuted}>
          {cfg.enabled ? `Enabled · r${cfg.revision}` : "Disabled"}
        </span>
      </div>

      {errMsg ? <div className={styles.bannerFail}>{errMsg}</div> : null}
      {notice ? <div className={styles.bannerOk}>{notice}</div> : null}

      <div className={styles.inlineForm} style={{ marginTop: "14px" }}>
        <label className={styles.checkLabel}>
          <input
            type="checkbox"
            checked={enabled}
            disabled={!canManage || busy}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          Enable semantic cache
        </label>
        <label className={styles.label}>
          Similarity threshold (0.50–0.99)
          <input
            className={styles.input}
            type="number"
            min="0.50"
            max="0.99"
            step="0.01"
            value={threshold}
            disabled={!canManage || busy}
            onChange={(e) => setThreshold(e.target.value)}
          />
        </label>
        <label className={styles.label}>
          TTL (seconds)
          <input
            className={styles.input}
            type="number"
            min="1"
            max="604800"
            value={ttl}
            disabled={!canManage || busy}
            onChange={(e) => setTtl(e.target.value)}
          />
        </label>
        <label className={styles.label}>
          Knowledge revision
          <input
            className={styles.input}
            value={kbRev}
            disabled={!canManage || busy}
            onChange={(e) => setKbRev(e.target.value)}
          />
        </label>
      </div>

      {canManage ? (
        <div className={styles.rowActions}>
          <VeyraButton
            label="Save cache policy"
            variant="primary"
            isDisabled={busy}
            onClick={() => void handleSave()}
          />
          <VeyraButton
            label="Invalidate route cache"
            variant="secondary"
            isDisabled={busy}
            onClick={() => void handleInvalidate()}
          />
        </div>
      ) : null}
    </section>
  );
}
