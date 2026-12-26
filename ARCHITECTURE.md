# Veyra Architecture

Veyra separates its **hosted evaluation topology** ([`scripts/public-demo.mjs`](scripts/public-demo.mjs)) from its **standalone distributed stack** so reviewers can evaluate the full product workflow immediately while production deployments retain durable storage, isolation, and asynchronous ingestion.

## 1. Hosted demo (`scripts/public-demo.mjs`)

```mermaid
flowchart LR
  Browser["Browser (veyra_demo cookie)"] --> FrontDoor["public-demo.mjs HTTP Front Door"]
  FrontDoor -->|"/sandbox/api/*"| RefundAgent["In-Process Refund Agent"]
  FrontDoor -->|"/api/*"| ControlPlane["In-Process Control Plane"]
  RefundAgent --> SandboxGW["Sandbox Gateway"]
  SandboxGW -->|"synthetic upstreams"| SimModels["Mock OpenAI / Groq"]
  SandboxGW -->|"in-memory ledger & traces"| MemStore["Per-Session Memory Store"]
  ControlPlane --> MemStore

  Evaluator["Evaluator Client"] -->|"/api/eval/team & /v1/chat/completions"| FrontDoor
  FrontDoor -->|"Bearer key + X-Tomato-Chaos"| EvalGW["Evaluation Gateway"]
  EvalGW -->|"VEYRA_LIVE_INFERENCE=false"| EvalSim["Mock groq-sim / gemini-sim"]
  EvalGW -->|"VEYRA_LIVE_INFERENCE=true"| LiveProviders["Live Groq + Gemini"]
  EvalGW -->|"traces discarded"| NullSink["No-op Trace Publisher"]
```

- **Session isolation**: Each browser receives an opaque `veyra_demo` cookie bound to a disposable in-memory workspace (15-minute idle expiration, capped at 24 concurrent sessions) in [`scripts/public-demo.mjs`](scripts/public-demo.mjs).
- **Isolated evaluator gateway**: External `/api/eval/team`, `/api/eval/providers`, and `/v1/chat/completions` requests hit a separate gateway instance whose traces are discarded by a no-op publisher.

## 2. Standalone stack

```mermaid
flowchart LR
  Client["App Client / Refund Agent"] --> Gateway["services/gateway"]
  Gateway --> Adapters["packages/provider-adapters"]
  Adapters --> Providers["Upstream LLM Providers"]

  Gateway -->|"reservations & usage"| PG[("PostgreSQL + pgvector")]
  Gateway -->|"RPM limits & breakers"| Redis[("Redis (AOF)")]
  Gateway -->|"optional embeddings"| Embedder["services/embedder"]
  Embedder -->|"vectors"| PG

  Gateway -->|"NonBlockingTraceBuffer"| Stream["Redis Streams (veyra:traces:v1)"]
  Stream --> TraceWorker["services/trace-worker"]
  TraceWorker -->|"idempotent upsert + ACK"| PG

  Console["apps/admin Console"] --> ControlPlane["services/control-plane"]
  ControlPlane --> PG
  ControlPlane -->|"eval jobs"| BullMQ["BullMQ (Redis)"]
  BullMQ --> EvalWorker["services/eval-runner"]
  EvalWorker --> Gateway
```

## 3. Key runtime guarantees

### Streaming fallback boundary

- **Pre-commit buffering**: For `stream: true` requests, [`services/gateway/src/server.ts`](services/gateway/src/server.ts#L2780-L2865) buffers upstream SSE frames until the first valid forwardable event (`isForwardableSseEvent`) arrives before committing HTTP `200`.
- **Safe failover vs. post-commit cutoff**: If an upstream times out, errors, or closes before a forwardable event is received, the gateway settles the attempt and safely fails over to the next candidate. Once HTTP `200` is committed and bytes flow to the client, an interrupted stream cannot switch models.
- **Schema-constrained streams**: Requests with `response_format.type=json_schema` buffer privately until Ajv validation succeeds (or single automatic repair completes) so invalid output never pre-commits HTTP `200`.
- **Tests**: [`services/gateway/src/resilience.test.ts`](services/gateway/src/resilience.test.ts), [`services/gateway/src/schemaGuard-04a.test.ts`](services/gateway/src/schemaGuard-04a.test.ts).

### One-use mock refund confirmation

- **Explicit server-bound token**: [`apps/refund-agent/src/server.ts`](apps/refund-agent/src/server.ts#L464-L545) never triggers `issue_refund` from model prose or user keywords alone. Eligibility checks mint a session-scoped `confirmationId` with a 5-minute TTL (`CONFIRMATION_TTL_MS`).
- **Atomic consume & verify**: `POST /sandbox/api/confirm` validates session ownership, expiry, and cancellation, sets `conf.used = true` before writing to prevent concurrent double-clicks, calls `orderStore.issueRefund`, and independently re-reads the stored receipt via `getReceiptByOrder` to verify `amountPaise`.
- **Database uniqueness**: In PostgreSQL mode, [`packages/db/migrations/0008_refund_sandbox.sql`](packages/db/migrations/0008_refund_sandbox.sql#L17-L31) enforces `UNIQUE (session_id, order_id)` on `mock_refund_receipts`.
- **Tests**: [`apps/refund-agent/src/refundAgent.test.ts`](apps/refund-agent/src/refundAgent.test.ts), [`packages/db/src/refundOrders.test.ts`](packages/db/src/refundOrders.test.ts).

### What survives a restart

- **Hosted demo (`scripts/public-demo.mjs`)**: Stateless across restarts by design; browser workspaces, ephemeral eval keys, and in-memory ledger/traces clear on restart or after 15 minutes idle.
- **Standalone stack**:
  - **PostgreSQL** ([`packages/db/migrations`](packages/db/migrations)): Persists teams, HMAC key digests, versioned route snapshots, per-attempt budget reservations/usage, prompt versions, evaluation runs, mock orders/receipts, semantic cache entries, and request traces (`0001_initial.sql` through `0011_approved_faq_records.sql`).
  - **Redis AOF + Trace Worker** ([`infra/docker-compose.yml`](infra/docker-compose.yml), [`services/trace-worker/src/worker.ts`](services/trace-worker/src/worker.ts)): Unprocessed trace events remain in Redis Stream `veyra:traces:v1`. On restart, `TraceWorker` reclaims stale un-ACKed entries (`claimStale` / `XAUTOCLAIM`), upserts idempotently into PostgreSQL, and ACKs only after DB commit.
- **Tests**: [`services/trace-worker/src/worker.test.ts`](services/trace-worker/src/worker.test.ts), [`packages/db/src/migrationRunner.test.ts`](packages/db/src/migrationRunner.test.ts).

## 4. Open items & integration gates

- **Gemini streaming tool-call compatibility**: Against Gemini's OpenAI-compatible endpoint, live streaming returned a valid tool call and one `[DONE]` marker, but reported `finish_reason: "stop"` instead of `"tool_calls"`. This fails the strict smoke gate in [`tests/smoke/real-providers.mjs`](tests/smoke/real-providers.mjs) (`validateStreamToolResult`).
- **Live infrastructure & load gates**: End-to-end execution against live PostgreSQL (`pgvector`), Redis/BullMQ ([`tests/integration/infra-gate.mjs`](tests/integration/infra-gate.mjs), [`tests/integration/prompts-evals-gate.mjs`](tests/integration/prompts-evals-gate.mjs)), local MiniLM embeddings ([`scripts/verify-local-embeddings.mjs`](scripts/verify-local-embeddings.mjs)), GitHub OAuth, and load benchmarks requires provisioned Docker services and external credentials and remains outside the self-contained unit/sandbox test run.
