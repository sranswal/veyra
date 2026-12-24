# Veyra | Operator console

Use DESIGN.md for materials, type and spacing. Preserve the existing request and trace screens. The new starting point for an operator is a decision about which team or failure to investigate. Team engineers should still land directly in their own activity.

## One investigation, two scopes

Platform operators open /overview across authorized teams. Team members open /activity for their selected team. Keep / working for existing demo links and query parameters. Keep /requests/:id stable. Only show implemented destinations. The desktop header holds the mark, workspace selector, environment text and account menu. A second quiet row holds Overview and Activity, later Routes and Administration. On phones stack scope above navigation and keep the environment visible. Never style simulation as production.

### 04A · Overview

Use one wide report. Example layout below is illustrative, never a seed for production.

    Veyra / All teams                         Simulation   Account
    Overview   Activity                       Updated 14:15 IST
    ─────────────────────────────────────────────────────────────
    Service health                  Last hour   24 hours   Refresh
    3 requests failed. Fallback recovered 18 others.
    ─────────────────────────────────────────────────────────────
    241 requests    p50 620 ms    p95 2.1 s    3/241 errors
    ─────────────────────────────────────────────────────────────
    Requests by outcome                          13:15–14:15 IST
    [one aligned time series with selectable intervals]
    ─────────────────────────────────────────────────────────────
    Team       Requests    Errors    Recovered    p95     Settled
    Support         120       3          18       2.6 s      ₹4.80
    Search          121       0           0       980 ms     ₹2.10
    ─────────────────────────────────────────────────────────────
    Settled ₹6.90    2 pending attempts    1 unpriced attempt

The summary sentence links to failed and recovered subsets independently. With healthy traffic, report measured totals without congratulatory copy. With zero traffic, show connection instructions appropriate to permissions. With a gap, identify missing telemetry before presenting rates.

Use an SVG or native layout with aligned time buckets. One terminal request has exactly one outcome category here — delivered directly, delivered after fallback, or failed/interrupted. A blocked request is a final error with its own reason filter. A successful repair alone is not fallback. Give bars labeled keyboard controls, a plain table equivalent and an accessible selected range. Selection opens filtered activity. Distinguish unobserved time from measured zero. No animated numbers or interpolated gaps.

Right-align numeric columns. Sort settled spend descending by default, allow errors and p95. Use team name to enter team scope when authorized. An aggregate-only viewer sees counts without links to private traces. Below 640px use labeled team summaries, preserving every value in a disclosure. No wide dashboard of repeated metric cards.

### Activity and trace

Preserve exact absolute interval, scope, environment, provider, status, sort and cursor in navigation. Back restores focus to the originating control. A manual refresh may advance a relative interval. Do not reshuffle an open investigation. Label the filter semantics of attempted vs final provider. Link a failed cell to that team's failures. Keep transport and business verdicts separate. Show trace delivery lag independently of budget accounting. Clear data on access loss.

### 04B · Teams, keys and spending

Select a team to open its current budget period, named owners, active keys and change history. Give settled, active reservations, uncertain holds and available balance separate labels. Pending holds are a subset of reserved capacity. Show an overage explicitly. Display UTC month boundaries in IST with date. Keep selected-range spend separate from monthly budget utilization. No forecast until representative history exists.

Owners issue a named key with RPM and receive the secret once. Never persist it in query caches, history or analytics. Subsequent rows show prefix, last use, status and revoke. Before revoke show the affected team and key. Before cap reduction show current commitments and whether new traffic would stop. Record changes and reject stale edits.

### 04C · Routes, privacy and sandbox

Show route editor beside an ordered decision preview with the evidence for each inclusion or exclusion. Permit preview without saving. Show policy version, price source, availability of quality evidence and cold-start behavior. Show counts of masked fields, blocked requests and schema repairs with links to permitted sanitized traces. Do not imply how many unique people were protected.

Keep fault injection inside an isolated simulator. Let the operator fail the primary, watch attempts and compare the result to a baseline. Show billed attempts, mock attempts and time separately. Never expose a general production chaos switch. Carry the same evidence panel into milestone 05.

## Review tasks

Ask a team engineer to find an interrupted stream, an operator to distinguish a recovered incident from a final error, and a restricted viewer to explain why details are unavailable. Verify which time window each person thinks spend covers. Capture clean, degraded, empty and denied states. Record observations rather than claiming usability before testing.
