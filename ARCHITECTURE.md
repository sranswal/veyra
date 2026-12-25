# Veyra architecture

## Public demo

```text
Browser → HTTP front door → private browser sandbox → refund agent → gateway
                                  │                              ├─ synthetic providers
                                  ├─ control plane → eval runner └─ trace buffer
                                  └─ in-memory ledger and traces
Evaluator → /api/eval/* and /v1/chat/completions → separate evaluation gateway
                                                → simulated or Groq + Gemini
```

The public entrypoint runs a single Node process. Each browser gets a disposable
workspace selected by an opaque cookie. The refund agent, ledger, routing and
prompt comparisons use synthetic data. The separate evaluation gateway supports
optional live providers. Its traces are discarded in this public profile.
Workspaces expire after 15 minutes idle. A restart clears in-memory data and keys.
This profile avoids requiring cloud database credentials to try the product.

## Standalone services

```text
Client → gateway → provider adapters
            ├─ PostgreSQL reservations and usage
            ├─ Redis rate limits and breaker state
            ├─ optional embedder → pgvector
            └─ bounded buffer → Redis Streams → trace worker → PostgreSQL
Console → control plane → PostgreSQL
                      └─ BullMQ → eval worker → gateway
Refund agent → gateway and mock order repository
```

Teams own key digests, versioned route snapshots, prompt versions, datasets and
budget periods. Each request can have several provider attempts. A billable attempt
has its own reservation and usage record. Session and order identify a mock receipt.
See [SQL migrations](packages/db/migrations) and [technical decisions](docs/architecture.md).

Accounting is synchronous where admission requires it. Trace delivery is best
effort. Streaming commits only after usable upstream content. After that point
an interrupted response cannot safely switch models. At higher traffic watch
provider quotas, open sockets, team budget lock waits, embedding latency and queue lag.
The standalone database, distributed worker and live model paths still need integration verification.
