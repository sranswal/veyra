# Veyra

## Public evaluation guide

Open the site in a new browser window. The root opens the refund sandbox.
No sign-in is needed. Use synthetic data only. Send the sample message, confirm
the mock refund and open its trace. Try the provider failure option, Routes and
Prompts. Browser workspaces start as Support Owner and reset after inactivity or restart.

The browser sandbox uses synthetic inference. The API reports its mode at
`/healthz` and in the `X-Veyra-Inference` response header. The default evaluation
profile uses deterministic replies, example token counts and mock prices.
These are not real provider quality or performance measurements.

### Reproduce the hosted build

Use Node 24 and pnpm 10.12.1 from the repository root.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @veyra/admin exec vite build --mode live --outDir dist-live
$env:TOMATO_EVAL_ENABLED="true"
node scripts/public-demo.mjs
```

Open http://127.0.0.1:8080. The public profile uses no local Docker.
The exact evaluation paths are POST /api/eval/team, GET /api/eval/providers
and POST /v1/chat/completions. Use the issued bearer key, model auto and
optional X-Tomato-Chaos header with fail-provider=groq or fail-provider=gemini.
Use only isolated free-tier accounts for a public evaluation. Live evaluation
requires GROQ_API_KEY, GROQ_MODEL, GEMINI_API_KEY, GEMINI_MODEL and
VEYRA_LIVE_INFERENCE=true on the host. The interactive UI stays simulated.
Never save credentials in Git. See [architecture](ARCHITECTURE.md).

### AI usage log

ChatGPT/Codex helped with product design, architecture, review, test planning,
documentation and the public hosting entrypoint. Antigravity assisted with
implementation, UI iteration and automated testing. Synthetic provider tests
are separate from real inference, database and load-test evidence.

Tomato's internal AI gateway for 40 product teams across five providers.

Product engineers should be able to trace a failed refund, replay it safely,
compare a fix across models and promote a prompt without redeploying their app.
Platform administrators manage keys, routing, privacy and spend across teams.

**Status** · Milestone 01 complete (console foundation). **Milestones 02–07
implemented** (infra Compose, Drizzle migrations `0001`–`0010` with
checksum-verified transactional runner, provisioning CLI, OpenAI/Groq adapters,
gateway routing/resilience/chaos, testable runtime factories
`createControlPlaneBootstrap`, `createControlPlaneRuntime`,
`createGatewayRuntime`, and `createRefundAgentRuntime`, persistent
`api_keys.key_scopes` service scopes, trusted prompt snapshot verification,
named-route resolution & `routeKey` drill-down, dynamic per-key RPM limits,
per-attempt budget reservations & open-hold recovery, literal Unicode/Hindi
blocked-topic enforcement, hardened PII redaction, bounded Ajv JSON schema
validation with single automatic repair, workspace RBAC/sessions & GitHub OAuth
behind config, team administration `/teams`, Routing Studio `/routes`, isolated
Chaos Playground, route-scoped Privacy Lens, `apps/refund-agent` with explicit
one-use confirmation and registry prompt pinning, immutable **Prompt Registry**
(`/prompts`), **`services/eval-runner`** with BullMQ/Redis queue & executable
worker (`workerMain.ts`), **Evaluation Studio** (`/evals/:runId`), and
default-off **Semantic Cache** with `pgvector` + isolated memory vector store,
strict tenant/revision partitioning, pair-level safety guards, cache evidence
in traces, and Cache Policy UI in Routing Studio). Live verification against
Docker PostgreSQL (`pgvector`)/Redis/BullMQ, real local Transformers.js MiniLM
embeddings, real GitHub OAuth, and real OpenAI/Groq credentials remains
**blocked / unverified** locally.

## Design handoff

Open [the offline study](docs/study.html) in a browser and select R-4821.
Read the [product decisions](docs/product.md), [interface specification](DESIGN.md)
and [gateway contract](docs/contract.md) before implementing the next milestone.

## Local setup & startup (Windows PowerShell)

Requires **Node 24 LTS** and **pnpm 10.12.1** (pinned via `packageManager` in
`package.json`). Use `npx.cmd` or `node` where PowerShell execution policy blocks
`npm.ps1`.

### 1. Install and configure environment

```powershell
npx.cmd -y pnpm@10.12.1 install
Copy-Item .env.example .env
# Populate VEYRA_KEY_PEPPER (random >= 16 chars), OPENAI_API_KEY, OPENAI_MODEL,
# GROQ_API_KEY and GROQ_MODEL locally in .env (never commit .env).
```

### 2. Docker-independent local simulation (Milestone 03A · synthetic upstreams)

Runs the real Fastify gateway, two controlled loopback HTTP synthetic upstreams,
the real trace worker, and the real control-plane read API in-process with
in-memory queue/store adapters. Forces primary failure via
`X-Tomato-Chaos: fail-provider=openai`, verifies streamed fallback tool calling
from Groq, confirms breaker isolation, and retrieves one request with two ordered
attempts through `/api/requests/:id`.

```powershell
npx.cmd pnpm@10.12.1 build
npx.cmd pnpm@10.12.1 sim:local
npx.cmd pnpm@10.12.1 sim:03b
npx.cmd pnpm@10.12.1 sim:03c
npx.cmd pnpm@10.12.1 sim:04a
node scripts/sim-04a.mjs --teams=40
npx.cmd pnpm@10.12.1 sim:04b
npx.cmd pnpm@10.12.1 sim:04c
npx.cmd pnpm@10.12.1 sim:05
npx.cmd pnpm@10.12.1 sim:06
npx.cmd pnpm@10.12.1 sim:07

# Operator-only scoped service-key provisioning (writes raw secret ONLY to --out, never stdout):
# DATABASE_URL=... VEYRA_KEY_PEPPER=... node scripts/provision-scoped-key.mjs issue --team support --scope eval_runner --label runner-v1 --out .secrets/eval.key

# Runnable loopback local embedding service (Transformers.js + pinned MiniLM artifact, zero external API calls):
# EMBEDDER_CACHE_DIR=.models/hf npx.cmd pnpm@10.12.1 start:embedder

# No-Docker real local embedding quality gate (fails explicitly when VEYRA_EMBEDDER_URL is unset):
# VEYRA_EMBEDDER_URL=http://127.0.0.1:8080 npx.cmd pnpm@10.12.1 verify:embeddings

# One-command 06 Prompt Registry + Evaluation Studio + Refund Sandbox simulation (SIMULATION ONLY):
node scripts/sim-06.mjs --serve
# In a second terminal:
npx.cmd pnpm@10.12.1 dev:live
# Open http://127.0.0.1:5173/prompts or http://127.0.0.1:5173/sandbox

# One-command 05 Tomato Refund Sandbox simulation (gateway :3001 + control-plane :3002 + refund-agent :3003, SIMULATION ONLY):
node scripts/sim-05.mjs --serve
# In a second terminal:
npx.cmd pnpm@10.12.1 dev:live
# Open http://127.0.0.1:5173/sandbox

# Opt-in real-provider refund-agent smoke test (connects ONLY through Veyra gateway; do not run without keys):
# VEYRA_REFUND_AGENT_URL=http://127.0.0.1:3003 node tests/smoke/refund-agent-real.mjs --required

# Optional: keep simulated gateway (:3001) + control-plane (:3002) running for live UI inspection
node scripts/sim-local.mjs --serve
# In a second terminal:
npx.cmd pnpm@10.12.1 dev:live
```

### Guardrails, policy semantics, and status codes (Milestone 03C)

- **Per-attempt accounting (`0004_guardrails_and_accounting.sql`)**: Every real provider dispatch (`primary`, `retry`, `fallback`, `repair`) reserves capacity independently against that candidate's pinned price revision. Timeouts, network failures, unreadable 2xx bodies, truncated streams, and post-dispatch cancellation retain durable `pending_hold` reservations until reconciled idempotently via `reconcilePendingAttempt` (`late_usage` or `confirmed_zero`) against the original period and pinned price.
- **Blocked topics (`403 blocked_topic_policy`)**: Enforced before cache lookup, routing, or paid reservations using Unicode NFKC normalization, lowercasing, punctuation/whitespace collapsing, and literal word/phrase boundaries across ASCII and Devanagari/Hindi. Tenant topic strings are treated strictly as literal data (never RegExp). Limitation: literal matching does not detect paraphrases, transliteration, or non-NFKC homoglyphs.
- **JSON Schema validation (`response_format.type=json_schema`)**: Strictly validated locally with bounded Ajv 8 (max 16 KB schema, depth 10, 250 nodes, 64 cached validators; no `$ref`, external loading, coercion, defaults, or unsafe regexes). Combining `tools` with `json_schema` returns `400 incompatible_response_format_with_tools`.
- **Single automatic repair**: One non-tool semantic repair runs per external request on completed invalid JSON/schema output using the same approved model, original deadline, fresh privacy/topic checks, fresh budget reservation, and **one** external RPM charge. Refusals, interrupted responses, and provider errors do not trigger repair. Twice-invalid output returns sanitized `502 schema_validation_failed` without exposing raw model text. Schema-constrained SSE streams buffer privately until validated before emitting HTTP 200; ordinary streaming stays incremental.
- **Deferred real-infrastructure checklist**: Live Docker Compose (`pgvector/pgvector:pg16`, `redis:7.4-alpine`), migrations `0001`–`0004` idempotency, isolated `test:infra`, concurrent Postgres per-attempt reservations & reconciliation, Redis Lua RPM/breaker races, stopped-worker `XAUTOCLAIM` recovery, cross-team Postgres 404 isolation, and `tests/smoke/real-providers.mjs --required` with real OpenAI/Groq credentials.

These upstreams are explicitly labeled **synthetic** and do **not** count as
real-provider inference or live Redis/PostgreSQL verification.

### 3. Offline sample console (no Docker or API keys needed)

```powershell
npx.cmd pnpm@10.12.1 dev
```

Or preview the bundled demo build:

```powershell
npx.cmd pnpm@10.12.1 --filter @veyra/admin build:demo
node apps/admin/node_modules/vite/bin/vite.js preview apps/admin --outDir dist-demo --host 127.0.0.1 --port 4173 --strictPort
```

Open `http://127.0.0.1:4173/` or `http://127.0.0.1:4173/requests/R-4821`.
Sample-only query flags: `/?demoState=empty`, `/?demoState=error`,
`/?demoState=loading`, `/requests/R-9999`.

### 3. Live local stack (requires Docker Desktop + provider keys)

```powershell
# Start loopback-only PostgreSQL (pgvector) and Redis (AOF persistence)
docker compose -f infra/docker-compose.yml up -d

# Build workspace packages and services
npx.cmd pnpm@10.12.1 build

# Apply repeatable SQL schema migration
npx.cmd pnpm@10.12.1 db:migrate

# Provision two isolated teams ("support", "payments") and default route snapshots.
# Raw keys are written ONLY to ignored .secrets/local-keys.json (never printed).
npx.cmd pnpm@10.12.1 db:provision

# Rotate a single team's key later (revokes prior active keys for that team)
npx.cmd pnpm@10.12.1 db:provision --rotate support

# Start backend services in separate PowerShell terminals (with .env loaded)
npx.cmd pnpm@10.12.1 start:gateway        # http://127.0.0.1:3001
npx.cmd pnpm@10.12.1 start:trace-worker   # consumes veyra:traces:v1
npx.cmd pnpm@10.12.1 start:control-plane  # http://127.0.0.1:3002 (loopback dev auth)

# Start the live console (same-origin Vite proxy /api -> control-plane)
npx.cmd pnpm@10.12.1 dev:live
```

### 4. Opt-in real-provider smoke check & deferred infrastructure gate

```powershell
# Optional mode (skips cleanly when unconfigured)
node tests/smoke/real-providers.mjs

# Required gate (fails on missing config, dupes, missing [DONE], bad tool args, or wrong/leaked trace)
$env:VEYRA_GATEWAY_URL="http://127.0.0.1:3001"
$env:VEYRA_CONTROL_PLANE_URL="http://127.0.0.1:3002"
$env:VEYRA_TEST_API_KEY="<key read privately from .secrets/local-keys.json>"
node tests/smoke/real-providers.mjs --required

# Deferred infrastructure gate (requires isolated PostgreSQL/pgvector + Redis test instances)
$env:VEYRA_TEST_DATABASE_URL="postgres://veyra:veyra_local_dev@127.0.0.1:5432/veyra_test"
$env:VEYRA_TEST_REDIS_URL="redis://127.0.0.1:6379"
npx.cmd pnpm@10.12.1 test:infra
```

### 5. Safe shutdown

Stop the Node processes with `Ctrl+C`, then stop local infrastructure (preserving
volumes) or wipe volumes explicitly:

```powershell
docker compose -f infra/docker-compose.yml down
# Optional full reset (deletes local database and Redis data):
# docker compose -f infra/docker-compose.yml down -v
```

### Troubleshooting

- **Missing Docker / Postgres / Redis**: `dev` and all deterministic tests run
  without infrastructure; live gateway/worker/control-plane commands require
  running PostgreSQL + Redis.
- **No requests appearing in live console**: confirm `trace-worker` is running
  and check `http://127.0.0.1:3001/healthz` for `tracePipeline.droppedCount` and
  `pendingCount`. Click **Refresh** in the console after async ingestion.
- **401 from control-plane**: ensure `CONTROL_PLANE_DEV_AUTH_ENABLED=true`,
  `NODE_ENV` is not `production`, and requests arrive via loopback (`dev:live`
  proxy).

## Checks and tests (PowerShell)

```powershell
npx.cmd pnpm@10.12.1 typecheck
npx.cmd pnpm@10.12.1 lint
npx.cmd pnpm@10.12.1 test
npx.cmd pnpm@10.12.1 build
node scripts/verify-no-fixtures.mjs
npx.cmd pnpm@10.12.1 --filter @veyra/admin build:demo
.\node_modules\.bin\playwright.cmd test --reporter=list
```

## Workspace layout

| Directory | Responsibility |
| --- | --- |
| apps/admin | Activity (`/`) and Request trace (`/requests/:id`) console (`dev`, `dev:demo`, `dev:live`) |
| packages/contracts | Canonical lowercase provider IDs, runtime validators, trace event types, metrics & formatters |
| packages/db | Drizzle schema, repeatable SQL migration (`0001_initial.sql`), HMAC key helpers, Postgres/memory stores, provisioning CLI |
| packages/provider-adapters | OpenAI & Groq adapters, fragmented UTF-8 SSE parser, tool delta accumulator, normalized errors |
| packages/ui | Astryx (`@astryxdesign/core` + `@astryxdesign/theme-neutral`) wrapper, design tokens, `VeyraMark`, `StatusMark` |
| services/gateway | `POST /v1/chat/completions`, bearer auth, nested PII redaction, incremental SSE, nonblocking trace buffer |
| services/trace-worker | Redis Streams consumer group, idempotent Postgres upsert, ACK after commit, stale-event reclaim |
| services/control-plane | Team-scoped `GET /api/activity` & `GET /api/requests/:id`, loopback-only dev session |
| infra | Loopback-only Docker Compose (`pgvector/pgvector:pg16`, `redis:7.4-alpine`) |
| tests/e2e & tests/smoke | Playwright browser suite & opt-in real-provider smoke script |

## Implementation handoff

See [docs/antigravity-first.md](docs/antigravity-first.md),
[docs/antigravity-second.md](docs/antigravity-second.md),
[docs/architecture.md](docs/architecture.md),
[docs/implementation-plan.md](docs/implementation-plan.md) and
[docs/contract.md](docs/contract.md).
