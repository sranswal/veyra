# Veyra · Product decisions for v1

Tomato's 40 teams need to answer two questions separately. Did the gateway deliver a response? Did the application do the right thing? Keep both answers visible throughout the product.

## Who sees what

| Role | Default view | Authority |
| --- | --- | --- |
| Product engineer | Team activity | Inspect permitted traces, draft prompts and run sandbox evals |
| Team owner | Team activity | Also issue and revoke keys, change routes and promote versions within assigned limits |
| Platform operator | All teams by spend | Manage teams, caps and provider health. Aggregate access alone grants no message access |
| Visitor | Isolated refund sandbox | Reset transient mock orders, try scenarios, inspect only this session |

Enforce scope on the server. Clear selected data immediately on team change. Never place credentials or message text in a URL. Keep the selected team, time range, filters and trace ID in shareable links. Check access again on open.

## First five minutes

1. Open the sandbox directly. Seed a delivered order outside its refund window. Offer an eligible damaged order as a second scenario. Show the applicable rule and an editable message.
2. Choose “Fail primary provider” for this request. Display the customer's conversation alongside actual events. Label injected faults separately from observed outages. For an eligible order show the mock ledger entry. Repeat the request and verify a single refund.
3. Open the trace. Separate transport success from a failed assertion. A deliberately flawed prompt may still respond correctly. Offer a labeled recorded failure for reliable practice. Never fabricate a live failure.
4. Open a draft from the failing trace. Replay sanitized input with frozen tool results. Save the case with an explicit expected outcome. Compare both versions on the same dataset. Open any changed case before deciding to promote.
5. For a real team with no traffic show “Send your first request”, a masked curl example, key creation for owners and a waiting state that links to the first matching trace. Keep samples separate from team metrics.

## Navigation and screen contracts

| Destination | Information and action | Edge behavior |
| --- | --- | --- |
| Activity / | Team, environment, date range, p50/p95, final error rate, spend and cache hits. Filter request rows by status, route, provider and fallback. Operators can drill from team spend into matching requests | Freeze row order during inspection. Offer “12 new requests”. Retain filters on Back |
| Trace /requests/:id | Route decision, prompt version, provider attempts and timings, redaction categories, cache decision, tokens, INR, finish reason. Group calls by agent session. Inspect a failed assertion next to the exact sanitized tool result | Show partial stream and last event. Disable replay when retention or permissions exclude content. Distinguish delayed ingestion from no traffic |
| Prompts /prompts/:name | Live pointer, immutable history, variable types and preview, editable draft and line diff. Create a dataset case from a trace | Block missing variables. On stale save keep the draft and offer comparison |
| Evaluations /runs/:id | Dataset revision, graders, progress, four version/model pairs, cost and latency. Select changed cases to see expected vs actual | Count missing results explicitly. Retry failed cells only. No promotion from partial or stale evidence |
| Routes /routes | Ordered compatible providers, cheapest/fastest/best quality, timeouts, breaker state, cache TTL and similarity, blocked topics and schema. Preview a decision before saving | Show exclusions and validation errors. Refuse a route without a compatible provider. Redaction always applies |
| Administration /teams | Spend by team, token and INR caps, period and reset time, keys, RPM, last use. Show a new secret once | Preview affected routes on revoke. On 429 distinguish RPM, tokens and spend, with reset and owner |
| Sandbox /sandbox | Refund chat, scenario controls, tool ledger and request timeline | Reset only this session. Clear test flags after each request. Public users cannot set arbitrary provider credentials or access control-plane actions |

## What counts as improvement

- Use one terminal gateway request per observation, including failures. Latency runs from arrival through last byte or termination. Report nearest-rank p50 and p95. Break out time to first token for streams. Final error rate counts final 4xx and 5xx plus interrupted streams once. A recovered attempt is a fallback success. Show denominator and selected IST interval.
- Spend sums provider-reported usage across billable attempts at the recorded rate and currency conversion. Mark missing usage pending. Separate eval spend from application spend. Cache hit rate divides hits by eligible lookups. Display an em dash for zero observations.
- A refund promise requires a successful matching tool receipt. Check structured decisions and the mock ledger deterministically. Review ambiguous prose manually. A gateway-only trace without an outcome is “Unverified”. Count success once per adjudicated session. Report coverage alongside cost per successful resolution.
- Compare immutable versions on identical cases and fixed model revisions with cache disabled. Record expected decision, tool constraints and critical cases. Count errors as failures. Inspect paired regressions even when aggregate accuracy rises. Show measured sample costs separately from any projected savings.
- Default release rule for refunds requires complete results, zero critical violations and no new failures on either model. Owner reviews cost and latency, confirms team, route, environment and exact version. Atomically move the pointer only if the expected live version still matches. Audit actor, time and run. Pin active sessions. Rollback restores the prior pointer for new sessions.

## Release evidence

Run [the contract](contract.md) against two real providers. Verify redacted logs, isolation, schema repair, quota races, Hindi digits, differing order IDs, negation, queue downtime and fallback before streaming. After bytes have streamed, surface interruption without appending another provider's answer. Measure 50 concurrent streams and document the overhead methodology. Test promotion and rollback without a deploy.

For usability, ask a support engineer to identify why an incorrect promise happened, a second engineer to reproduce it without changing an order, and an owner to identify the cheaper passing candidate and roll back. Record elapsed time, wrong turns and whether anyone mistook a successful HTTP response for a resolved refund. These are planned tests.

Defer autonomous switching, MCP, online experiments and generalized agent analysis until the incident workflow works. Keep all mandatory gateway and administration requirements in scope.
