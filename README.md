# Veyra

Tomato's internal AI gateway for 40 product teams across five providers.

Product engineers should be able to trace a failed refund, replay it safely,
compare a fix across models and promote a prompt without redeploying their app.
Platform administrators manage keys, routing, privacy and spend across teams.

**Status** · Repository scaffold. Services are planned and have no runtime yet.

## Service boundaries

| Directory | Responsibility |
| --- | --- |
| services/gateway | Authenticate, enforce limits, redact, cache, route and stream responses |
| services/control-plane | Manage team policies, keys, budgets, prompts and datasets |
| apps/admin | Inspect traces, team spend, error rates and p50/p95 latency |
| services/trace-worker | Consume queued redacted events and persist traces off the request path |
| services/eval-runner | Compare prompt versions across models on accuracy, latency and INR cost |
| apps/refund-agent | Resolve refunds against mock orders using only the gateway for inference |
| tests | Exercise contracts, provider failures, isolation and concurrent streams |

## First milestone

Send a refund request through the gateway with a team key. Force the primary
provider to fail, stream the fallback response and verify the redacted trace
and usage charge. Repeat with a second team to check isolation.

See [the gateway contract](docs/contract.md) before implementing a service.
