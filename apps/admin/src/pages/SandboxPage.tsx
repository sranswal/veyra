import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { Link } from "react-router-dom";
import {
  REFUND_SCENARIOS,
  formatDuration,
  formatInrFromMicro,
  formatInrFromPaise,
  type RefundExecutionEvent,
  type RefundScenarioId,
  type RefundSessionStateResponse,
  type RefundTurnResult,
  type WorkspaceSession,
} from "@veyra/contracts";
import { VeyraButton } from "@veyra/ui";
import { AppShell } from "../components/AppShell.js";
import type { SimulationPersonaOption } from "../data/repository.js";
import styles from "./SandboxPage.module.css";

interface SandboxPageProps {
  session?: WorkspaceSession | null;
  personas?: readonly SimulationPersonaOption[];
  onPersonaSelect?: (personaId: string) => void;
  onLogout?: () => void;
}

function outcomeLabel(turn: RefundTurnResult): { text: string; tone: "ok" | "warn" | "fail" } {
  switch (turn.businessOutcome) {
    case "refund_verified":
      return { text: "Refund verified", tone: "ok" };
    case "duplicate_prevented":
      return { text: "Already refunded", tone: "warn" };
    case "eligibility_denied":
      return { text: "Not eligible", tone: "warn" };
    case "clarification_needed":
      return turn.pendingConfirmation
        ? { text: "Confirmation needed", tone: "warn" }
        : { text: "Needs clarification", tone: "warn" };
    case "order_not_found":
      return { text: "Order not found", tone: "warn" };
    case "ledger_mismatch_suppressed":
      return { text: "Unverified claim blocked", tone: "fail" };
    case "receipt_write_failed":
      return { text: "Receipt save failed", tone: "fail" };
    case "post_commit_interrupted":
      return { text: "Refund saved, reply interrupted", tone: "warn" };
    default:
      return { text: "Service error", tone: "fail" };
  }
}

function humanGatewayStatus(status: RefundTurnResult["gatewayStatus"]): string {
  switch (status) {
    case "delivered":
      return "Delivered";
    case "interrupted":
      return "Interrupted";
    default:
      return "Error";
  }
}

function humanPolicyDecision(decision: RefundTurnResult["policyDecision"]): string {
  switch (decision) {
    case "allowed":
      return "Allowed";
    case "denied":
      return "Denied";
    case "clarification_needed":
      return "Clarification needed";
    default:
      return "Not checked";
  }
}

function humanEventLabel(ev: RefundExecutionEvent): string {
  if (ev.synthetic) return "Skipped";
  switch (ev.kind) {
    case "turn_started":
      return "Started";
    case "gateway_request":
      return "Model call";
    case "provider_attempt":
      return "Attempt";
    case "redaction_observed":
      return "Privacy mask";
    case "tool_called":
      return "Tool call";
    case "tool_result":
      return "Order lookup";
    case "policy_decision":
      return "Policy check";
    case "receipt_verified":
      return "Receipt verified";
    case "receipt_write_failed":
      return "Save failed";
    case "ledger_mismatch":
      return "Blocked claim";
    case "turn_completed":
      return "Completed";
    default:
      return "Error";
  }
}

interface EventGroup {
  key: string;
  title: string;
  gatewayRequestId: string | null;
  events: RefundExecutionEvent[];
}

function groupEvents(events: readonly RefundExecutionEvent[]): EventGroup[] {
  const groups: EventGroup[] = [];
  let current: EventGroup | null = null;
  let callIndex = 0;

  for (const ev of events) {
    if (ev.kind === "gateway_request" && ev.gatewayRequestId) {
      callIndex += 1;
      current = {
        key: `call_${ev.gatewayRequestId}_${ev.seq}`,
        title: `Model call ${callIndex}`,
        gatewayRequestId: ev.gatewayRequestId,
        events: [ev],
      };
      groups.push(current);
    } else if (
      current &&
      ev.gatewayRequestId &&
      ev.gatewayRequestId === current.gatewayRequestId
    ) {
      current.events.push(ev);
    } else {
      current = null;
      const last = groups[groups.length - 1];
      if (last && !last.gatewayRequestId && ev.kind !== "turn_started") {
        last.events.push(ev);
      } else {
        groups.push({
          key: `stage_${ev.seq}`,
          title: ev.kind === "turn_started" ? "Turn start" : "Outcome & receipt",
          gatewayRequestId: null,
          events: [ev],
        });
      }
    }
  }
  return groups;
}

export function SandboxPage({
  session,
  personas,
  onPersonaSelect,
  onLogout,
}: SandboxPageProps) {
  const inspectorRef = useRef<HTMLElement | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollGenRef = useRef(0);
  const lastSeqRef = useRef(0);

  const [state, setState] = useState<RefundSessionStateResponse | null>(null);
  const [liveEvents, setLiveEvents] = useState<RefundExecutionEvent[]>([]);
  const [scenarioId, setScenarioId] = useState<RefundScenarioId>("eligible_damaged");
  const [message, setMessage] = useState(REFUND_SCENARIOS[0]?.defaultMessage ?? "");
  const [failPrimary, setFailPrimary] = useState(false);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const stopPolling = useCallback(() => {
    pollGenRef.current += 1;
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
  }, []);

  const mergeEvents = useCallback(
    (incoming: readonly RefundExecutionEvent[]) => {
      if (incoming.length === 0) return;
      setLiveEvents((prev) => {
        const seen = new Set(prev.map((e) => e.eventId));
        const next = [...prev];
        for (const ev of incoming) {
          if (!seen.has(ev.eventId)) {
            seen.add(ev.eventId);
            next.push(ev);
          }
          if (ev.seq > lastSeqRef.current) {
            lastSeqRef.current = ev.seq;
          }
        }
        return next.sort((a, b) => a.seq - b.seq);
      });
    },
    [],
  );

  const startLivePolling = useCallback(() => {
    stopPolling();
    const gen = pollGenRef.current;
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;

    const tick = async () => {
      while (!ctrl.signal.aborted && pollGenRef.current === gen) {
        try {
          const res = await fetch(
            `/sandbox/api/events?afterSeq=${lastSeqRef.current}`,
            { credentials: "include", signal: ctrl.signal },
          );
          if (res.ok) {
            const payload = (await res.json()) as {
              events?: RefundExecutionEvent[];
              lastSeq?: number;
            };
            if (pollGenRef.current === gen && payload.events) {
              mergeEvents(payload.events);
              if (typeof payload.lastSeq === "number" && payload.lastSeq > lastSeqRef.current) {
                lastSeqRef.current = payload.lastSeq;
              }
            }
          }
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    };
    void tick();
  }, [mergeEvents, stopPolling]);

  const loadSession = useCallback(async () => {
    try {
      const res = await fetch("/sandbox/api/session", { credentials: "include" });
      if (!res.ok) throw new Error(`Sandbox API returned HTTP ${res.status}.`);
      const data = (await res.json()) as RefundSessionStateResponse;
      setState(data);
      const maxSeq = data.events.reduce((m, e) => Math.max(m, e.seq), 0);
      lastSeqRef.current = maxSeq;
      setLiveEvents([...data.events]);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "Refund sandbox service is not running. Start it with: pnpm sim:05 --serve",
      );
    }
  }, []);

  useEffect(() => {
    document.title = "Veyra · Refund Sandbox";
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/sandbox/api/session", {
          credentials: "include",
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`Sandbox API returned HTTP ${res.status}.`);
        const data = (await res.json()) as RefundSessionStateResponse;
        if (!ctrl.signal.aborted) {
          setState(data);
          lastSeqRef.current = data.events.reduce((m, e) => Math.max(m, e.seq), 0);
          setLiveEvents([...data.events]);
        }
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setErrorMsg(
          err instanceof Error
            ? err.message
            : "Refund sandbox service is not running. Start it with: pnpm sim:05 --serve",
        );
      }
    })();
    return () => {
      ctrl.abort();
      stopPolling();
    };
  }, [stopPolling]);

  const activeScenario = useMemo(
    () => REFUND_SCENARIOS.find((s) => s.id === scenarioId) ?? REFUND_SCENARIOS[0],
    [scenarioId],
  );

  const selectedOrder = useMemo(
    () =>
      activeScenario
        ? state?.orders.find((o) => o.orderId === activeScenario.defaultOrderId) ?? null
        : null,
    [state?.orders, activeScenario],
  );

  const activeTurn = useMemo(() => {
    if (!state || state.turns.length === 0) return null;
    if (selectedTurnId) {
      const found = state.turns.find((t) => t.turnId === selectedTurnId);
      if (found) return found;
    }
    return state.turns[state.turns.length - 1] ?? null;
  }, [state, selectedTurnId]);

  const pendingConfirmation = state?.pendingConfirmation ?? activeTurn?.pendingConfirmation ?? null;

  const displayedEvents = useMemo(() => {
    if (busy) {
      const activeTurnIds = new Set(state?.turns.map((t) => t.turnId) ?? []);
      const inFlight = liveEvents.filter((e) => !activeTurnIds.has(e.turnId));
      if (inFlight.length > 0) return inFlight;
    }
    return activeTurn?.events ?? [];
  }, [busy, liveEvents, state?.turns, activeTurn?.events]);

  const groupedEvents = useMemo(() => groupEvents(displayedEvents), [displayedEvents]);

  const handleScenarioChange = (nextId: RefundScenarioId) => {
    setScenarioId(nextId);
    setSaveNotice(null);
    const next = REFUND_SCENARIOS.find((s) => s.id === nextId);
    if (next) {
      setMessage(next.defaultMessage);
      setFailPrimary(nextId === "primary_outage");
    }
  };

  const handleSubmit = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!message.trim() || busy) return;
    setBusy(true);
    setErrorMsg(null);
    setSaveNotice(null);
    startLivePolling();
    try {
      const res = await fetch("/sandbox/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          message: message.trim(),
          orderId: activeScenario?.defaultOrderId,
          scenarioId,
          failPrimary: Boolean(state?.chaosHookAllowed && failPrimary),
        }),
      });
      const body = (await res.json()) as RefundTurnResult & { error?: { message?: string } };
      if (!res.ok) {
        throw new Error(body.error?.message ?? `Request failed (HTTP ${res.status}).`);
      }
      setSelectedTurnId(body.turnId);
      setMessage("");
      setFailPrimary(false);
      setLiveAnnouncement(`${outcomeLabel(body).text}. ${body.businessSummary}`);
      await loadSession();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Turn failed.");
    } finally {
      stopPolling();
      setBusy(false);
    }
  };

  const handleConfirmRefund = async () => {
    if (!pendingConfirmation || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/sandbox/api/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ confirmationId: pendingConfirmation.confirmationId }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        message?: string;
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(body.error?.message ?? `Confirmation failed (HTTP ${res.status}).`);
      }
      setLiveAnnouncement(body.message ?? "Mock refund confirmed.");
      await loadSession();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Confirmation failed.");
      await loadSession();
    } finally {
      setBusy(false);
    }
  };

  const handleCancelConfirmation = async () => {
    if (!pendingConfirmation || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/sandbox/api/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ confirmationId: pendingConfirmation.confirmationId }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(body.error?.message ?? `Cancellation failed (HTTP ${res.status}).`);
      }
      setLiveAnnouncement("Refund confirmation cancelled. No refund issued.");
      await loadSession();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Cancellation failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAsTestCase = async () => {
    if (!activeTurn || !state) return;
    setErrorMsg(null);
    setSaveNotice(null);
    const matchingUserMsg = [...state.messages]
      .reverse()
      .find((m) => m.role === "user" && m.turnId === activeTurn.turnId);
    const sanitizedText = (matchingUserMsg?.content ?? "Synthetic refund check for order")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL_REDACTED]")
      .replace(/(\+91[\s-]?)?\d[\d\s-]{8,}\d/g, "[PHONE_REDACTED]");
    try {
      const teamSlug = session?.teams[0]?.slug ?? "support";
      const res = await fetch(
        `/api/teams/${encodeURIComponent(teamSlug)}/eval-datasets/refund-regression/cases`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          credentials: "include",
          body: JSON.stringify({
            title: `Saved from ${activeTurn.orderId ?? "sandbox"} (${outcomeLabel(activeTurn).text})`,
            customerMessage: sanitizedText,
            orderId: activeTurn.orderId ?? "ORD-3490",
            expectedOutcome: activeTurn.businessOutcome,
            critical:
              activeTurn.businessOutcome === "ledger_mismatch_suppressed" ||
              activeTurn.businessOutcome === "receipt_write_failed",
            prohibitedTools:
              activeTurn.policyDecision === "denied" ? ["issue_refund"] : [],
            requiredTools: ["get_order"],
            frozenOrderState: selectedOrder ?? null,
          }),
        },
      );
      if (res.ok) {
        setSaveNotice("Saved sanitized test case to Refund regression dataset.");
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        setErrorMsg(
          body.error?.message ??
            "Could not save test case. Sign in as a team owner or platform operator in Prompts.",
        );
      }
    } catch {
      setErrorMsg("Control-plane API is unavailable to save this test case right now.");
    }
  };

  const handleReset = async () => {
    stopPolling();
    setBusy(true);
    setErrorMsg(null);
    setSaveNotice(null);
    try {
      const res = await fetch("/sandbox/api/reset", {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to reset sandbox session.");
      setSelectedTurnId(null);
      setFailPrimary(false);
      lastSeqRef.current = 0;
      setLiveEvents([]);
      const current = REFUND_SCENARIOS.find((s) => s.id === scenarioId);
      setMessage(current?.defaultMessage ?? "");
      setLiveAnnouncement("Sandbox conversation reset.");
      await loadSession();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Reset failed.");
    } finally {
      setBusy(false);
    }
  };

  const modeBadge =
    state?.simulationMode || session?.isSimulated ? "Sandbox · Simulation" : "Sandbox";

  return (
    <AppShell
      sectionLabel="Refund Sandbox"
      modeBadge={modeBadge}
      session={session ?? null}
      {...(personas ? { personas } : {})}
      {...(onPersonaSelect ? { onPersonaSelect } : {})}
      {...(onLogout ? { onLogout } : {})}
      showSubnav={true}
    >
      <div className={styles.srOnly} aria-live="polite">
        {liveAnnouncement}
      </div>

      <div className={styles.headerRow}>
        <div>
          <span className={styles.simBadge}>Isolated sandbox · Mock INR only</span>
          <h1 className={styles.title} style={{ marginTop: "8px" }}>
            Tomato refund resolution
          </h1>
          <p className={styles.subtitle}>
            A gateway delivering HTTP 200 is not the same as a verified refund. Test a
            scenario, confirm eligible refunds explicitly, and inspect the real execution.
          </p>
        </div>
        <div className={styles.headerActions}>
          <div className={styles.inspectJumpBtn}>
            <VeyraButton
              label="Inspect run"
              variant="secondary"
              onClick={() =>
                inspectorRef.current?.scrollIntoView({ behavior: "auto", block: "start" })
              }
            />
          </div>
          <VeyraButton
            label="Reset conversation"
            variant="secondary"
            isDisabled={busy}
            onClick={() => void handleReset()}
          />
        </div>
      </div>

      {errorMsg ? (
        <div className={styles.errorBanner} role="alert">
          {errorMsg}
        </div>
      ) : null}

      {saveNotice ? (
        <div className={styles.outcomeBoxOk} role="status">
          {saveNotice}{" "}
          <Link to="/prompts" className={styles.traceLink}>
            Open Prompts
          </Link>
        </div>
      ) : null}

      <hr className={styles.rule} />

      <div className={styles.split}>
        <section className={styles.supportPane} aria-labelledby="support-heading">
          <div className={styles.paneHead}>
            <h2 id="support-heading" className={styles.paneTitle}>
              Tomato Customer Support
            </h2>
            <span className={styles.paneMeta}>
              {state
                ? state.promptName
                  ? `${state.promptName} · ${state.promptVersion}`
                  : `Prompt ${state.promptVersion}`
                : "Loading…"}
            </span>
          </div>

          <div className={styles.scenarioBar}>
            <label className={styles.label}>
              Scenario
              <select
                className={styles.select}
                value={scenarioId}
                onChange={(e) => handleScenarioChange(e.target.value as RefundScenarioId)}
                aria-label="Refund scenario"
              >
                {REFUND_SCENARIOS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
            <p className={styles.scenarioHelp}>{activeScenario?.description}</p>
          </div>

          {selectedOrder ? (
            <div className={styles.orderCard} data-testid="selected-order-card">
              <div>
                <div className={styles.orderTitle}>
                  {selectedOrder.orderId} · {selectedOrder.restaurantName}
                </div>
                <div className={styles.orderSub}>
                  {selectedOrder.itemSummary} · {selectedOrder.status}
                  {selectedOrder.receiptId ? " · Refunded" : ""}
                </div>
              </div>
              <div className={styles.orderAmount}>
                {formatInrFromPaise(selectedOrder.amountPaise)}
              </div>
            </div>
          ) : (
            <div className={styles.orderCard}>
              <div>
                <div className={styles.orderTitle}>{activeScenario?.defaultOrderId}</div>
                <div className={styles.orderSub}>No order found in this sandbox session.</div>
              </div>
            </div>
          )}

          {activeTurn ? (
            (() => {
              const label = outcomeLabel(activeTurn);
              const boxClass =
                label.tone === "ok"
                  ? styles.outcomeBoxOk
                  : label.tone === "warn"
                    ? styles.outcomeBoxWarn
                    : styles.outcomeBoxFail;
              return (
                <div className={boxClass} data-testid="business-outcome-banner" role="status">
                  <p className={styles.outcomeHeadline}>{label.text}</p>
                  <p style={{ margin: "4px 0 0" }}>{activeTurn.businessSummary}</p>
                  {activeTurn.verifiedReceipt ? (
                    <p className={styles.receiptMeta} data-testid="authoritative-receipt">
                      Receipt {activeTurn.verifiedReceipt.receiptId} ·{" "}
                      {formatInrFromPaise(activeTurn.verifiedReceipt.amountPaise)} · Order{" "}
                      {activeTurn.verifiedReceipt.orderId}
                    </p>
                  ) : null}
                </div>
              );
            })()
          ) : null}

          {pendingConfirmation ? (
            <div className={styles.confirmCard} data-testid="refund-confirmation-card">
              <p className={styles.confirmTitle}>
                Confirm mock refund for {pendingConfirmation.orderId}
              </p>
              <p className={styles.scenarioHelp}>
                This writes a single mock receipt for{" "}
                <strong>{formatInrFromPaise(pendingConfirmation.amountPaise)}</strong> bound to
                this order. No real money moves.
              </p>
              <div className={styles.confirmActions}>
                <VeyraButton
                  label={`Confirm mock refund · ${formatInrFromPaise(pendingConfirmation.amountPaise)}`}
                  variant="primary"
                  isDisabled={busy}
                  onClick={() => void handleConfirmRefund()}
                />
                <VeyraButton
                  label="Cancel"
                  variant="secondary"
                  isDisabled={busy}
                  onClick={() => void handleCancelConfirmation()}
                />
              </div>
            </div>
          ) : null}

          <div className={styles.conversation} aria-label="Customer conversation">
            {!state || state.messages.length === 0 ? (
              <p className={styles.emptyChat}>
                Choose a scenario and send a message to run the real agent and tool loop
                through Veyra.
              </p>
            ) : (
              state.messages.map((m) => (
                <div
                  key={m.id}
                  className={m.role === "user" ? styles.msgUser : styles.msgAssistant}
                >
                  <span className={styles.msgRole}>
                    {m.role === "user" ? "Customer" : "Tomato Support"}
                  </span>
                  {m.content}
                </div>
              ))
            )}
          </div>

          <form className={styles.composer} onSubmit={(e) => void handleSubmit(e)}>
            <label className={styles.label}>
              Customer message
              <textarea
                className={styles.textarea}
                rows={2}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Ask for a refund or order help…"
              />
            </label>
            <div className={styles.composerRow}>
              {state?.chaosHookAllowed ? (
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={failPrimary}
                    onChange={(e) => setFailPrimary(e.target.checked)}
                  />
                  Fail primary for this turn
                </label>
              ) : (
                <span className={styles.paneMeta}>Chaos hook disabled</span>
              )}
              <VeyraButton
                label={busy ? "Running…" : "Send message"}
                variant="primary"
                type="submit"
                isDisabled={busy || !message.trim()}
              />
            </div>
          </form>
        </section>

        <aside
          ref={inspectorRef}
          className={styles.inspectorPane}
          aria-labelledby="inspector-heading"
          data-testid="execution-inspector"
        >
          <div className={styles.paneHead}>
            <h2 id="inspector-heading" className={styles.paneTitle}>
              Live execution inspector
            </h2>
            <span className={styles.paneMeta}>
              {busy ? "Streaming events…" : state?.promptVersion ?? "—"}
            </span>
          </div>

          {state && state.turns.length > 0 ? (
            <div className={styles.turnTabs} role="tablist" aria-label="Agent turns">
              {state.turns.map((t, idx) => (
                <button
                  key={t.turnId}
                  type="button"
                  role="tab"
                  aria-selected={activeTurn?.turnId === t.turnId}
                  className={`${styles.turnTab} ${activeTurn?.turnId === t.turnId ? styles.turnTabActive : ""}`}
                  onClick={() => setSelectedTurnId(t.turnId)}
                >
                  Turn {idx + 1}
                </button>
              ))}
            </div>
          ) : null}

          {activeTurn ? (
            <>
              <div className={styles.verdictGrid}>
                <div className={styles.verdictCell}>
                  <span className={styles.verdictLabel}>Gateway delivery</span>
                  <span className={styles.verdictVal}>
                    {humanGatewayStatus(activeTurn.gatewayStatus)}
                  </span>
                </div>
                <div className={styles.verdictCell}>
                  <span className={styles.verdictLabel}>Policy decision</span>
                  <span className={styles.verdictVal}>
                    {humanPolicyDecision(activeTurn.policyDecision)}
                  </span>
                </div>
                <div className={styles.verdictCell}>
                  <span className={styles.verdictLabel}>Business outcome</span>
                  <span className={styles.verdictVal}>{outcomeLabel(activeTurn).text}</span>
                </div>
                <div className={styles.verdictCell}>
                  <span className={styles.verdictLabel}>Receipt check</span>
                  <span className={styles.verdictVal}>
                    {activeTurn.ledgerMismatchDetected
                      ? "Mismatch blocked"
                      : activeTurn.verifiedReceipt
                        ? "Verified"
                        : "None"}
                  </span>
                </div>
              </div>

              <div className={styles.moneySplit}>
                <span>
                  Refund:{" "}
                  <span className={styles.moneyStrong}>
                    {activeTurn.verifiedReceipt
                      ? formatInrFromPaise(activeTurn.verifiedReceipt.amountPaise)
                      : "₹0"}
                  </span>
                </span>
                <span>
                  Sim model cost:{" "}
                  <span className={styles.moneyStrong}>
                    {activeTurn.anyUsagePending && activeTurn.totalInferenceCostMicroInr === 0
                      ? "Usage pending"
                      : `${formatInrFromMicro(activeTurn.totalInferenceCostMicroInr)}${activeTurn.anyUsagePending ? " (+ pending)" : ""}`}
                  </span>
                </span>
              </div>

              <div className={styles.inspectorActions}>
                <VeyraButton
                  label="Save as test case"
                  variant="secondary"
                  isDisabled={busy}
                  onClick={() => void handleSaveAsTestCase()}
                />
              </div>
            </>
          ) : null}

          {groupedEvents.length > 0 ? (
            <div className={styles.groupList} aria-label="Grouped execution events">
              {groupedEvents.map((g) => (
                <section key={g.key} className={styles.eventGroup}>
                  <div className={styles.groupHead}>
                    <h3 className={styles.groupTitle}>{g.title}</h3>
                    {g.gatewayRequestId ? (
                      <Link
                        to={`/requests/${encodeURIComponent(g.gatewayRequestId)}`}
                        className={styles.traceLink}
                      >
                        Trace
                      </Link>
                    ) : null}
                  </div>
                  <ol className={styles.eventList}>
                    {g.events.map((ev) => (
                      <li key={ev.eventId} className={styles.eventItem}>
                        <span className={styles.eventKind}>{humanEventLabel(ev)}</span>
                        <span>{ev.summary}</span>
                        {ev.durationMs !== null && ev.durationMs !== undefined ? (
                          <span className={styles.paneMeta}>
                            {" "}
                            · {formatDuration(ev.durationMs)}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </section>
              ))}
            </div>
          ) : (
            <p className={styles.emptyChat}>
              Send a message to inspect gateway requests, provider fallbacks, redactions,
              tool calls, and receipt verification.
            </p>
          )}

          {activeTurn || state ? (
            <details className={styles.techDetails}>
              <summary className={styles.techSummary}>Technical details</summary>
              <dl className={styles.techGrid}>
                <dt>Session</dt>
                <dd>{state?.sessionId ?? "—"}</dd>
                {activeTurn ? (
                  <>
                    <dt>Turn</dt>
                    <dd>{activeTurn.turnId}</dd>
                    <dt>Prompt digest</dt>
                    <dd>{activeTurn.promptDigest ?? "local-default"}</dd>
                    {activeTurn.verifiedReceipt ? (
                      <>
                        <dt>Receipt ID</dt>
                        <dd>{activeTurn.verifiedReceipt.receiptId}</dd>
                      </>
                    ) : null}
                  </>
                ) : null}
              </dl>
            </details>
          ) : null}
        </aside>
      </div>
    </AppShell>
  );
}
