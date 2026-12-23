# Veyra | Build sequence

Use [architecture](architecture.md) for boundaries, [contract](contract.md) for external behavior and [product](product.md) for release semantics. Each milestone ends with a runnable demo, tests, commands in README and a short evidence note. Finish one before starting the next.

| Step | Deliverable | Exit test |
| --- | --- | --- |
| 01 · Console foundation | Follow [the first prompt](antigravity-first.md). Build real Activity and Trace routes against a local fixture adapter. Establish design skills, tokens and automated browser checks | Deep-link R-4821, inspect contradictory verdicts, return with filters retained, run offline. No live claims |
| 02 · First real request (M1, M7) | Compose PostgreSQL, Redis, gateway, control API and trace worker. Migrate two teams, provision keys privately, implement both adapters, stream and nonstream tools, minimal redaction, request IDs and async trace reads. Connect console behind dev auth | One real streamed tool call per provider, fragmented arguments reassemble correctly. Verify redacted trace. A different team cannot read it. Stopping worker leaves inference responsive |
| 03 · Traffic controls (M2, M3, M5) | Add rolling RPM, atomic reservations, per-attempt settlement, policy routing, backoff, breaker, privacy, blocked topics and schema repair. Implement exact eval hooks behind flag. No public access until controls pass | Exercise auto and unknown names, fail each provider, 429/5xx/timeout, half-open race, partial stream, budget race, missing usage, one repair, leak scan and hooks disabled by default |
| 04 · Operator console (M7, G1) | GitHub OAuth and membership enforcement, teams, revoke and rotate keys, limits, policy editor, trace filters, spend and latency rollups. Remove fixture access from production | Owner creates a team and changes a route. Engineer receives forbidden on admin calls. Metrics reconcile with seeded ledger including fallback and missing events |
| 05 · Refund sandbox (M8) | Session-scoped mock orders, lookup, eligibility and issue tools, bounded agent loop, ledger assertions, event stream and reset. Agent has no provider secrets | Inject a failure, observe recovery, verify eligible receipt exactly once. Ineligible order never writes. Distinguish false claim from gateway failure |
| 06 · Prompt lifecycle (M6) | Version editor, variable validation, sanitized replay, case authoring, BullMQ jobs, paired diff, promotion and rollback. Connect study flow to real evidence | 20 cases × 2 versions × 2 models = 80 recorded cells. Block incomplete or regressing runs. Promote without deploy. Verify old session stays pinned and new session changes |
| 07 · Semantic cache (M4) | Pin embedding artifact, enable pgvector partition filters, threshold calibration, TTL and hit metrics for approved FAQs only | Paraphrase hits, opposite intent, changed amounts, IDs, policies, team, expired values and tool requests miss or bypass. Report false hits and latency with embedder unavailable |
| 08 · Release (G2) | CI, Caddy, evaluation deployment, load harness, failure drills, security review and walkthrough. Document real costs and limitations | Run checklist below against deployment. Attach measured results and sanitized screenshots. Confirm public repository visibility and creation date against unlock |

## Release checklist

- Run black-box tests through public ingress for the exact eval endpoints, both provider names, bearer keys, auto, SSE, tools and chaos. Confirm provider IDs are real and available to this account.
- Run parallel quota and tenant isolation tests. Scan proxy logs, traces, application logs, queues and browser payloads for synthetic PII and credentials. Verify revocation and fail-closed paths.
- Explain the hot path and breaker using an actual trace. Record p50/p95, hit denominator, interrupted responses, overhead at 50 streams, and the first bottleneck under increased traffic.
- Demo the live sandbox separately from recorded fixtures. Show a real paired evaluation, a blocked promotion and a rollback. Test the reset flow between demos.
- Only after these gates consider G3 shadow comparisons, read-only MCP reporting, online A/B metrics or additional Hindi privacy cases. No shadowing sensitive or stateful requests.
