<p align="center">
  <img src="docs/assets/veyra-logo.svg" alt="Veyra logo" width="56" height="52" />
</p>

<h1 align="center">Veyra</h1>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/Node-24-339933?logo=node.js&logoColor=white" alt="Node 24" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/pnpm-10.12.1-F69220?logo=pnpm&logoColor=white" alt="pnpm 10.12.1" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <strong>Tomato's internal AI gateway and observability console for multi-provider routing, privacy and budget guardrails, and end-to-end tool-calling traces.</strong>
</p>

<p align="center">
  <a href="https://veyra-sranswal.onrender.com"><strong>Live Demo</strong></a> ·
  <a href="ARCHITECTURE.md">Architecture</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#verification-matrix">Verification</a>
</p>

---

## Interactive walkthrough

Veyra opens directly into the **Refund Sandbox** (`/sandbox`) with pre-seeded synthetic orders so reviewers can test failover, policy guardrails, and trace inspection without provisioning external credentials.

1. **Inject a provider failure** — Check **Fail primary for this turn** to simulate a primary upstream `503`.
2. **Send the sample message** — Submit `"My order arrived damaged. Can I get a refund?"`.
3. **Confirm the mock refund** — Click **Confirm mock refund · ₹349** to atomically issue and verify the mock receipt.
4. **Inspect the trace** — Click **Trace** on the recovered model call to view the fallback attempts, token/cost accounting, redaction status, and policy checks.

![Veyra Refund Sandbox and Trace Walkthrough](docs/assets/veyra-demo.gif)

### Recovered trace view

![Veyra trace view showing Groq fallback after injected OpenAI 503](docs/assets/trace-view.png)

## Quickstart

Requires **Node 24** and **pnpm 10.12.1** (pinned via `packageManager` in [`package.json`](package.json)).

### 1. Self-contained local demo

Starts the single-process evaluation server (`scripts/public-demo.mjs`) with isolated per-browser workspaces and deterministic local upstreams (`X-Veyra-Inference: simulation`):

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @veyra/admin exec vite build --mode live --outDir dist-live
$env:TOMATO_EVAL_ENABLED="true"
node scripts/public-demo.mjs
```

Open `http://127.0.0.1:8080`.

### 2. Hosted evaluator request (temporary key + streaming completion)

Provision an ephemeral evaluation key and stream a completion with chaos fault injection (`X-Tomato-Chaos: fail-provider=groq`):

```bash
export VEYRA_DEMO_URL="http://127.0.0.1:8080" # or your hosted demo URL
export VEYRA_EVAL_KEY="$(curl -fsSL -X POST "$VEYRA_DEMO_URL/api/eval/team" -H "Content-Type: application/json" -d '{}' | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.api_key)")"

curl -fsSL -N -X POST "$VEYRA_DEMO_URL/v1/chat/completions" \
  -H "Authorization: Bearer $VEYRA_EVAL_KEY" \
  -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Check refund status for order ORD-3490."}]}'
```

To enable live provider routing on the host, set `VEYRA_LIVE_INFERENCE=true` alongside isolated free-tier `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, and `GEMINI_MODEL` environment variables. Never commit credentials to version control.

## Verification matrix

| Surface | Scope | Verified evidence | Notes & open items |
| --- | --- | --- | --- |
| **Interactive Sandbox & Core Suite** | [`scripts/public-demo.mjs`](scripts/public-demo.mjs), `sim:local`, `sim:03b`–`sim:07`, `dev` / `build:demo` | `pnpm typecheck`, `pnpm lint`, `pnpm test` (30 files, 90 tests), `node scripts/verify-no-fixtures.mjs`, and end-to-end browser walkthrough | Uses deterministic local upstreams and in-memory stores for repeatable, zero-dependency evaluation |
| **Live Provider Evaluator** | `VEYRA_LIVE_INFERENCE=true` and [`tests/smoke/real-providers.mjs`](tests/smoke/real-providers.mjs) | Live Groq/Gemini routing paths implemented; negative SSE and trace smoke assertions pass offline | **Open Gemini issue**: Gemini's OpenAI-compatible stream returns a valid tool call and one `[DONE]` marker, but emits `finish_reason: "stop"` instead of `"tool_calls"`, failing the strict smoke gate |
| **Distributed Stack** | `gateway`, `trace-worker`, `control-plane`, `eval-runner`, `embedder`, `refund-agent`, [`infra/docker-compose.yml`](infra/docker-compose.yml) | Workspace packages build cleanly; runtime factories, migrations, and queue/store contracts verified via unit tests | Full PostgreSQL (`pgvector`), Redis/BullMQ (`pnpm test:infra`), local MiniLM embeddings (`pnpm verify:embeddings`), GitHub OAuth, and load benchmarks require live infrastructure and credentials |

## AI usage log

ChatGPT/Codex helped with product design, architecture, review, test planning, documentation and the public hosting entrypoint. Antigravity assisted with implementation, UI iteration and automated testing. Synthetic provider tests are separate from real inference, database and load-test evidence.

## Distributed stack setup

For full multi-service execution backed by PostgreSQL (`pgvector`) and Redis:

```powershell
npx.cmd -y pnpm@10.12.1 install
Copy-Item .env.example .env
# Populate VEYRA_KEY_PEPPER (>= 16 chars) and provider keys locally in .env (never commit .env).

docker compose -f infra/docker-compose.yml up -d
npx.cmd pnpm@10.12.1 build
npx.cmd pnpm@10.12.1 db:migrate
npx.cmd pnpm@10.12.1 db:provision

# Start services in separate PowerShell terminals:
npx.cmd pnpm@10.12.1 start:gateway        # http://127.0.0.1:3001
npx.cmd pnpm@10.12.1 start:trace-worker   # consumes veyra:traces:v1
npx.cmd pnpm@10.12.1 start:control-plane  # http://127.0.0.1:3002
npx.cmd pnpm@10.12.1 dev:live             # http://127.0.0.1:5173
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for service topology, streaming fallback boundaries, one-use refund confirmation, and restart durability.

## Quality checks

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
| [`apps/admin`](apps/admin) | Activity, Trace, Routes, Teams, Prompts, Evals, and Refund Sandbox console |
| [`apps/refund-agent`](apps/refund-agent) | Mock Tomato refund agent with explicit one-use confirmation and prompt pinning |
| [`packages/contracts`](packages/contracts) | Canonical provider IDs, validators, trace event types, metrics, and cache schemas |
| [`packages/db`](packages/db) | Drizzle schema, SQL migrations (`0001`–`0011`), HMAC key helpers, Postgres/memory stores |
| [`packages/provider-adapters`](packages/provider-adapters) | OpenAI, Groq, and OpenAI-compatible adapters, UTF-8 SSE parser, tool delta accumulator |
| [`packages/ui`](packages/ui) | Astryx wrapper, design tokens, `VeyraMark`, `StatusMark` |
| [`services/gateway`](services/gateway) | `POST /v1/chat/completions`, auth, PII redaction, routing/chaos, accounting, SSE, trace buffer |
| [`services/trace-worker`](services/trace-worker) | Redis Streams consumer group, idempotent Postgres upsert, ACK after commit, stale reclaim |
| [`services/control-plane`](services/control-plane) | Team-scoped REST API, RBAC/sessions, routing/prompt/eval management |
| [`services/eval-runner`](services/eval-runner) | BullMQ/Redis evaluation queue worker |
| [`services/embedder`](services/embedder) | Local Transformers.js MiniLM embedding server |
| [`infra`](infra) | Loopback-only Docker Compose (`pgvector/pgvector:pg16`, `redis:7.4-alpine`) |
| [`tests`](tests) | Playwright E2E (`tests/e2e`), integration gates (`tests/integration`), provider smoke (`tests/smoke`) |

## Further reading

- [ARCHITECTURE.md](ARCHITECTURE.md) — hosted demo vs. standalone stack, fallback boundaries, and durability
- [DESIGN.md](DESIGN.md) and [`docs/product.md`](docs/product.md) — interface specification and product decisions
- [`docs/contract.md`](docs/contract.md) and [`docs/architecture.md`](docs/architecture.md) — gateway contract and technical decisions
