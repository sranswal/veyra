# Antigravity | Close Milestone 02

Read docs/antigravity-second.md and the existing implementation. Preserve all ongoing edits. Work only on verification and fixes for milestone 02. No commit, push, global install, public deployment or new roadmap features. Continue independent work if infrastructure is unavailable.

## Make local startup repeatable

1. The current scripts read process.env without loading root .env. Provide deterministic workspace-root configuration for filtered pnpm commands, with exported variables taking precedence. Give each service only the settings it needs. Keep provider secrets out of Vite, workers, smoke clients and logs. Never overwrite existing .env. Test startup from a fresh PowerShell terminal using synthetic values.
2. packages/db/src/cli/provision.ts uses process.cwd() under a filtered workspace. Use a single documented ignored root .secrets location independent of working directory. Make provisioning idempotent. Re-running it must not mint additional active keys. Validate --rotate before any mutation, including empty and unknown slugs. Scope rotation to the requested local key, preserve the other team's stored key, use a DB transaction and atomic file replacement with an explicit recovery path for partial failure. Do not silently rotate missing secrets. Test repeated provisioning and rotation against isolated test data only.
3. Document exact commands to run services in separate terminals and wait for readiness. Add an example smoke command that reads a local test key without displaying it. Do not copy credentials into chat, the README or command history.

## Turn tests/smoke/real-providers.mjs into a verification gate

- Separate optional local mode from explicit required mode. Required mode must fail on missing configuration, absent control URL, duplicate provider model IDs, skipped providers or failed assertions. Report results per provider and call type. Never print secrets or raw response bodies.
- Assert successful HTTP status, valid response type, nonempty assistant response, distinct request IDs and matching provider/model from persisted traces. Require both nonstreaming and streaming requests for each provider.
- Parse SSE incrementally. Reassemble deltas by tool index, verify ping_status with target demo, tool finish reason, exactly one DONE and no stream errors. Verify usage where available, otherwise record pending. Preserve the gated first-byte test with controlled upstreams.
- Poll the trace API for BOTH request IDs with bounded backoff and a deadline. Assert the matching trace, successful final state, correct provider and model, and absence of raw content. Retry only expected ingestion delay. Add negative tests for HTTP 500, missing DONE, bad arguments, persistent 404 and wrong provider. Prove they exit nonzero without paid calls.

## Run the infrastructure gate independently of paid inference

Add a repeatable integration command using isolated PostgreSQL and Redis, real gateway, worker and control API processes, plus deterministic local upstreams. Use dedicated test database, stream, group and synthetic credentials. Refuse destructive resets of shared resources. Make it usable in Linux CI with service containers if the Windows machine lacks Docker. Do not publish or trigger CI yourself.

Run migrations twice, provision both teams, check cross-team 404 and persisted attempts. Start the group, stop the worker, send two successful requests, verify events reached Redis and traces are absent from PostgreSQL, restart the worker and verify one persisted request per ID, correct attempts and no pending entries. Separately recover a delivered but unacknowledged event. Capture sanitized counts and timings. Verify the live UI against these traces, labeling upstreams synthetic.

Run opt-in real provider checks only with authorized configured keys and bounded inputs. Run existing quality checks. Report measured results separately for local doubles, real database/queue recovery and live OpenAI/Groq. Give exact remaining blockers and evidence. Stop before milestone 03.
