# Veyra | Architecture decision record 001

Accepted for v1. Implementation targets the [product](product.md), [gateway contract](contract.md) and [design](../DESIGN.md). This is a specification, not a deployment report.

## Stack and boundaries

| Layer | Decision | Reason |
| --- | --- | --- |
| Workspace | Node 24 LTS, strict TypeScript, pnpm workspaces, one lockfile | One language for HTTP, workers, tools and UI. Independent start scripts and Docker targets |
| Data plane | Fastify, native fetch and Web Streams, SSE parser, Ajv, Prometheus metrics | Own cancellation, streaming boundaries and usage reconciliation directly |
| Inference | OpenAI and Groq via separate adapters, model IDs from environment | Exercise two independent providers. Verify streaming, streamed tools and usage against each before enabling a model |
| Control plane | Fastify, Zod contracts, Drizzle with reviewed SQL migrations, GitHub OAuth and opaque server sessions | Explicit team memberships, publish immutable snapshots, keep browser and inference credentials separate |
| Storage | PostgreSQL with pgvector, Redis, BullMQ | One durable relational store. Redis handles short windows, policy invalidation and job dispatch |
| Semantic cache | Dedicated CPU embedding process using Transformers.js and a pinned multilingual MiniLM model, normalized cosine similarity in pgvector | Keep model initialization and CPU work away from the event loop. Test English, Hindi and mixed language before enabling each route |
| Console | React 19, Vite, React Router, TanStack Query and Table, CSS Modules, CSS variables, Astryx neutral primitives behind local wrappers | Internal SPA, URL-addressable investigations and a custom evidence layout. Isolate beta library changes |
| Tests and deployment | Vitest, Fastify inject, Playwright, k6, GitHub Actions, Docker Compose and Caddy on a Linux VM | Reproduce the same service topology locally and on the evaluation host |

Pin exact dependencies in the lockfile. Use a single managed PostgreSQL database and persistent Redis in production when available. The single-host evaluation deployment has no host-level failover. Budget and trace storage share database resources in v1.

## Runtime topology

```text
SDK or refund server ── bearer ──► gateway ──► selected provider
                                     │ ├────► Redis RPM, policy invalidation
                                     │ ├────► PostgreSQL snapshots and usage ledger
                                     │ └────► embedding service → pgvector (eligible only)
                                     └─ tryOffer → bounded buffer → Redis Stream
                                                                       ↓
Browser → Caddy → admin SPA → control API → PostgreSQL ◄──────── trace worker
                    │              └──► BullMQ → eval runner → gateway
                    └──► refund server → mock orders
```

Caddy terminates TLS. Send /v1/* and the two exact /api/eval/* test endpoints to gateway, other /api/* to control, /sandbox/api/* to refund server, remaining routes to SPA. Preserve prefixes and flush SSE immediately. No Redis, database or worker ports on the public interface. Workers use independent connections and concurrency caps. No request waits on the trace store or on the control HTTP service.

## Monorepo

- apps/admin owns the console and sandbox view. apps/refund-agent owns orchestration, mock ledger and session-scoped events. Only the gateway holds inference provider secrets.
- services/gateway, control-plane, trace-worker, eval-runner and embedder are independently runnable. packages/contracts contains public shapes, sanitized events and runtime validators. packages/db owns schema and migrations. packages/ui owns tokens and primitive wrappers. packages/provider-adapters is imported only by gateway.
- infra contains Docker targets, Compose, Caddy and dashboards. tests holds cross-service fixtures, contract and load scripts. Keep service logic out of shared packages.

## Request path

1. Generate a request ID. Verify a high-entropy key by keyed digest, check revocation and derive team from the key. Never trust a team header. Bound payload size, tools and deadlines. Redact nested text, arguments, retrieved context and schema examples before logging, embedding or provider access. Reject unsupported content and use allowlisted log fields. Run blocked-topic checks on normalized input. Mask output before storing or logging it.
2. Enforce atomic per-key rolling 60-second limits in Redis with a Lua script using unique request IDs and server time. Return Retry-After plus a stable error code. Reject new work on limiter failure with 503. Fetch one immutable route and prompt snapshot, pinned for this call. Invalidate cached policies on publish with bounded TTL and direct refresh on version mismatch. Resolve new session prompt pointers against committed state.
3. Known models prefer the requested deployment within policy. Unknown names including auto use team policy. Filter by tool, stream, context, privacy and schema support. Order by estimated INR, recent healthy time to first token or approved eval score. Use configured order for ties and cold starts. No silent downgrade of capabilities.
4. Only explicitly approved, read-only FAQ routes use semantic lookup. Partition by team, route revision, prompt version, model compatibility group, embedding revision, locale and generation settings. Require exact match for numbers, entities, polarity and safety-sensitive distinctions or bypass when uncertain. Exclude PII, tools, personal orders, schemas and multi-turn sessions. Check expiry and calibrated threshold. Skip on embedding timeout. Cache only complete validated responses. Never charge a hit as a provider call. Count eligible lookups separately.
5. In a short PostgreSQL transaction atomically reserve conservative token and INR ceilings against the team's period row before each billable attempt. Include message framing, tools and maximum completion. Reject over-cap with 429 and reset time. Store integer micro-INR, authoritative usage, immutable rates and FX revision. No transaction spans network I/O. Settle each attempt idempotently, including fallback and repair. Release confirmed unused capacity. Quarantine ambiguous disconnects for reconciliation, alert on stale holds, never silently charge zero. Fail closed if accounting is unavailable.
6. Start with a total deadline of 30 s, first-event deadline of 5 s and idle timeout of 10 s, configurable by route. Retry transient 429/5xx/timeouts once with bounded full jitter, respect Retry-After or skip to a backup if too long. Cap at three transport attempts, preserving one for fallback. The chaos hook skips its named provider for this request only, without poisoning shared health. Track a breaker per deployment and credential pool in Redis. Five consecutive transient failures open for 30 s. Permit one leased half-open probe, close on success or reopen on failure. Exclude caller cancellation, policy errors and synthetic faults. Alert on auth/config errors.
7. Parse SSE across arbitrary byte boundaries, preserve chunk IDs, tool indexes, argument fragments, finish reasons, usage and one [DONE]. Request provider usage internally even if hidden from the client. Honor backpressure and abort on disconnect. Before first downstream content, fallback is possible. After commitment terminate with a documented stream error and mark interrupted. Never splice answers. For schema mode buffer, validate with bounded Ajv schemas, allow exactly one separately budgeted repair then return validated chunks or a structured error. Report the buffering tradeoff.
8. End the user path with the final response. Persist authoritative usage independently of trace delivery, keeping pending holds for interrupted settlement. Emit sanitized attempt and terminal events by nonblocking bounded offer. Background drain to Redis Streams, consumer group upsert by event ID then ACK, reclaim idle jobs, cap retention and dead-letter poison events. On overflow increment drops and display degraded coverage. This is best effort, not lossless. Trace lag cannot change accounting.

## Data ownership and jobs

| Owner | Main records and invariants |
| --- | --- |
| Control | teams, memberships, key digests, period limits, immutable policies, deployments, prompt versions, live pointers, audit log. Unique team + prompt + version. Compare-and-swap promotion and rollback |
| Gateway | budget periods, reservations, usage attempts, cache entries. Unique request + attempt. Index team + period. Provider cost never comes from trace aggregations |
| Trace worker | events, requests, attempts, agent sessions, outcomes. Partition by date, index team + time + request. Store sanitized content only by opt-in with expiry. Metadata-only disables replay |
| Eval runner | datasets, immutable cases, runs, cells and grades. Unique run + case + version + model. Durable pending rows, retry dispatch from DB, idempotent job IDs. Do not silently rerun ambiguous billed cells |
| Refund server | mock orders and refund receipts scoped to sandbox session. Unique refund per order. Validate identity, eligibility and amount inside the transaction. Store receipt before returning success |

Use tenant-qualified foreign keys and row-level policies with transaction-local team scope. Grant service roles minimum access. Verify GitHub identity against an allowlisted membership. Use secure HttpOnly same-site cookies, CSRF checks, OAuth state and short sessions. Never allow a public demo user to create production keys. Evaluation team creation uses shared provisioning logic, bounded quotas and expiring teams. Enable TOMATO_EVAL_ENABLED only on the evaluation environment. Keep hook names and response shapes exact.

Eval runner sends pinned model requests through the gateway with cache and cross-model fallback disabled, scoped credentials and separate spend tags. Compare two prompts on two models using identical cases, fixed tool responses and the release rules in product.md. A provider failure stays visible in that cell. The live refund server reports tool events and outcomes with trace IDs. Never infer a successful refund from assistant prose.

## Scaling and verification

At 10×, measure hot team-row lock waits, active streams, provider quota, embedding queue depth, Redis lag and trace write I/O first. Scale stateless gateways, bound eval traffic, bypass overloaded optional cache and isolate trace partitions before adding another datastore. Only shard budget reservations with preallocated bounded allowances. Test rapid revocation, Redis restart, queue outage and client cancellation.

For 50 concurrent streams use a deterministic upstream on the same network, warm up, record request arrival, upstream dispatch, first upstream event and first downstream write with a monotonic clock. Per request add pre-dispatch and first-event forwarding time, then compute p95. Report network-inclusive client timing separately, sample size, duration, cache mode, errors, hardware and git SHA. Target under 50 ms gateway overhead. Measure real providers separately. No performance claim before evidence.
