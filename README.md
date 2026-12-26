# Veyra

[![Node 24](https://img.shields.io/badge/Node-24-339933?logo=node.js&logoColor=white)](package.json)
[![pnpm 10.12.1](https://img.shields.io/badge/pnpm-10.12.1-F69220?logo=pnpm&logoColor=white)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

Veyra is Tomato's internal AI gateway and observability console for routing requests across providers, enforcing privacy and budget guardrails, and tracing tool-calling workflows end to end.

**Live demo:** [Open the Refund Sandbox](https://veyra-sranswal.onrender.com/)

## 60-second walkthrough

1. Open `/sandbox` in a browser (no sign-in required; workspaces start as **Support Owner** with synthetic data and reset after 15 minutes idle or server restart).
2. Check **Fail primary for this turn** to inject a synthetic primary provider failure.
3. Send the pre-filled sample message (`My order arrived damaged. Can I get a refund?`).
4. Click **Confirm mock refund · ₹349** when prompted to issue and verify the mock receipt.
5. Click **Trace** on the recovered model call to inspect the fallback attempts, token/cost metadata, redaction status, and policy result.

![Veyra trace view showing Groq fallback after injected OpenAI 503](docs/assets/trace-view.png)

## Quickstart examples

### 1. Docker-free local demo

Requires **Node 24** and **pnpm 10.12.1** (pinned via `packageManager` in [`package.json`](package.json)).

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @veyra/admin exec vite build --mode live --outDir dist-live
$env:TOMATO_EVAL_ENABLED="true"
node scripts/public-demo.mjs
```

Open `http://127.0.0.1:8080`. The public demo runs in a single Node process with no Docker, no external database, and synthetic inference (`X-Veyra-Inference: simulation`).

### 2. Hosted evaluator request (temporary key + streaming completion)

Provision a short-lived evaluation key and stream a completion with an injected provider failure (`X-Tomato-Chaos: fail-provider=groq`):

```bash
export VEYRA_DEMO_URL="https://veyra-sranswal.onrender.com"
export VEYRA_EVAL_KEY="$(curl -fsSL -X POST "$VEYRA_DEMO_URL/api/eval/team" -H "Content-Type: application/json" -d '{}' | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.api_key)")"

curl -fsSL -N -X POST "$VEYRA_DEMO_URL/v1/chat/completions" \
  -H "Authorization: Bearer $VEYRA_EVAL_KEY" \
  -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Check refund status for order ORD-3490."}]}'
```

Use only isolated free-tier accounts when enabling live inference (`VEYRA_LIVE_INFERENCE=true` with `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, and `GEMINI_MODEL` set on the host). Never commit credentials to Git.

## Verification matrix

| Mode | What it runs | Evidence & current status | Known gaps / unverified paths |
| --- | --- | --- | --- |
| **Simulated browser sandbox** | [`scripts/public-demo.mjs`](scripts/public-demo.mjs), `sim:local`, `sim:03b`–`sim:07`, `dev` / `build:demo` | **Verified locally**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (30 files, 90 tests), `node scripts/verify-no-fixtures.mjs`, and browser sandbox walkthrough | Deterministic synthetic upstreams and in-memory stores only; not real provider latency, quality, or DB persistence |
| **Live Groq / Gemini evaluator** | `VEYRA_LIVE_INFERENCE=true` on [`scripts/public-demo.mjs`](scripts/public-demo.mjs) and [`tests/smoke/real-providers.mjs`](tests/smoke/real-providers.mjs) | Supports real Groq + Gemini routing when host keys are configured; negative smoke tests pass offline | **Open Gemini issue**: live Gemini stream returned a valid tool call and one `[DONE]` marker, but reported `finish_reason: "stop"` instead of `"tool_calls"`, failing the strict smoke check |
| **Standalone stack** | `gateway`, `trace-worker`, `control-plane`, `eval-runner`, `embedder`, `refund-agent`, [`infra/docker-compose.yml`](infra/docker-compose.yml) | Builds cleanly; unit/contract/factory tests pass with in-memory adapters | **Unverified locally**: live Docker PostgreSQL (`pgvector`) / Redis / BullMQ (`pnpm test:infra`), real local Transformers.js MiniLM embeddings (`pnpm verify:embeddings`), real GitHub OAuth, and load-test claims |

## AI usage log

ChatGPT/Codex helped with product design, architecture, review, test planning, documentation and the public hosting entrypoint. Antigravity assisted with implementation, UI iteration and automated testing. Synthetic provider tests are separate from real inference, database and load-test evidence.

## Standalone local stack (Docker + PostgreSQL + Redis)

For full multi-service local development with persistent storage:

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

See [ARCHITECTURE.md](ARCHITECTURE.md) for service boundaries, streaming fallback semantics, one-use refund confirmation, and restart durability.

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
| [`tests`](tests) | Playwright E2E (`tests/e2e`), infra gates (`tests/integration`), provider smoke (`tests/smoke`) |

## Further reading

- [ARCHITECTURE.md](ARCHITECTURE.md) — hosted demo vs. standalone stack, fallback boundaries, and durability
- [DESIGN.md](DESIGN.md) and [`docs/product.md`](docs/product.md) — interface specification and product decisions
- [`docs/contract.md`](docs/contract.md) and [`docs/architecture.md`](docs/architecture.md) — gateway contract and technical decisions
