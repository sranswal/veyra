# Gateway contract

Expose OpenAI-compatible `POST /v1/chat/completions` with
`Authorization: Bearer <api_key>`, SSE streaming and tool calls.
Route unknown models, including `auto`, using the team's policy.
Support at least two real providers.

## Evaluation deployment

Use `TOMATO_EVAL_ENABLED=true` to enable the following hooks. Default to disabled.

- `POST /api/eval/team` accepts optional `rpm`, `budget_inr` and `blocked_topics` fields and returns `{"api_key":"..."}`.
- `GET /api/eval/providers` returns `{"providers":["<name>", "..."]}`.
- `X-Tomato-Chaos: fail-provider=<name>` forces that provider to fail for this request only. Verify another provider succeeds.

## Implementation checks

- Enforce per-key RPM and team token and INR budgets with explicit 429 responses. Reconcile charges with provider usage.
- Support cheapest, fastest and best-quality policies. Bound retries with backoff and a circuit breaker for 429, 5xx and timeouts.
- Redact phone, email, Aadhaar and PAN before inference and logging. Enforce blocked topics and allow one JSON schema repair retry.
- Isolate embedding cache entries by team and request context. Configure threshold and TTL, measure hits and bypass stateful refund actions.
- Keep trace storage off the hot path. Record route, provider, token counts, INR cost, latency, cache hit, fallback and errors.
- Compare two variable-based prompt versions across two models on a fixed dataset. Promote without deployment.
- Replay against mock tools only. Verify eligibility and prevent duplicate refunds in the tool executor.
