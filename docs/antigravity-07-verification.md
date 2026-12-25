# 07.1 | Make the semantic cache safe and measurable

Read docs/antigravity-07.md, docs/architecture.md, docs/contract.md and DESIGN.md. Implement the following corrections before performance benchmarking. Preserve existing staged and unstaged changes. No paid calls, global installs, Docker dependency, deployment or Git index changes. Keep the cache off by default.

## 1. Trust the source before sharing answers

In services/gateway/src/server.ts a clean provider completion currently becomes approvedAnswer. A finish reason of stop cannot establish approval. Add regression tests first. Require a server-managed approved FAQ record with team, route, locale, intent, knowledge revision, approved canonical text and active status. Only seed a reusable entry when the query matches an authorized intent and the response is verified against that record. Exact canonical text equality is sufficient for v1. Keep ordinary unapproved answers out of shared storage. Recheck active approval on hit. Purge or ignore old unverified entries. Keep policy decisions server-side.

Test a successful but incorrect answer followed by a paraphrase, output containing synthetic PII, revoked source, wrong tenant, expired config, edited system context and changed policy. Always bypass unsupported message roles, custom instructions, structured outputs including json_object, eval and fault traffic. Use a positive allowlist for supported parameters. Do not equate omitted temperature to explicit zero unless normalized identically upstream. Include the effective approved deployment compatibility and configuration generation in the partition. Prevent concurrent stale writes from resurrecting invalidated entries. No raw input, output or vectors in telemetry.

## 2. Wire the real bootstraps

The gateway and control plane currently receive semanticCacheStore in the simulation but not normal startup. Wire createPgSemanticCacheStore to both runtime factories. Wire createLocalHttpEmbeddingClient from allowlisted configuration into normal gateway startup. Fail safely on unavailable model or storage, bound lookup and write times and never disable normal guardrails or limits. Test actual bootstrap factories with injected DB and network boundaries. Never import a deterministic embedder in production startup.

Close the remaining key lifecycle gap. PostgreSQL reads key_scopes but no private issuer was found. Provide an explicit operator-only local CLI to issue, rotate and revoke scoped keys for a specified team and service. Ensure ordinary public key creation cannot grant internal scopes. Store only digests in DB, write credentials only to a restricted ignored file and test with isolated paths. Keep credential material out of output.

## 3. Supply the local embedding service

Implement a runnable services/embedder workspace package with Transformers.js, a verified immutable model artifact revision and actual 384-dimensional normalized sentence embeddings. The current @rev1 string alone does not identify the model artifact. Verify model identity, pooling, tokenizer, dimensionality and finite norm. Provide documented setup, local files/cache location, health and readiness, bounded inputs, queue limits, timeouts and clean shutdown. Bind to loopback for local use. Never send FAQ text to an external embedding endpoint. Do not use paid inference. If artifacts cannot be acquired, finish implementation and test with injected inference, explicitly recording the real gate as blocked.

## 4. Replace print-only checks with a quality gate

scripts/verify-local-embeddings.mjs currently logs scores. Compute predictions using the production decision path, including threshold, eligibility and pair safety. Calibrate on a disjoint labeled split, lock settings before held-out evaluation and report both confusion matrices, precision, recall, false hits and sample counts. Include difficult negations, Hindi and quantity changes. Report undefined metrics honestly. Fail required mode on missing or wrong model, malformed vectors, failed verification, any critical false hit or no positive matches. A constant-vector or deterministic fake must never qualify. Include one end-to-end real embedding test with local memory retrieval, a controlled inference upstream, a paraphrase and an unsafe near-match. Capture hit/miss latency distributions and timings separately from synthetic tests.

## 5. Complete the mandatory hit-rate metric

packages/db/src/overview.ts already maps cache_decision and cache_eligible. Extend the shared aggregation, response validators and Overview UI now. Show hits / (hits + completed misses), numerator, denominator, bypass, unavailable and calls avoided. Unknown legacy metadata is separate. For zero lookups show an em dash. Aggregate across authorized scope and selected time before pagination. Link permitted counts to matching Activity subsets. Example acceptance case: 2 hits, 3 misses, 4 bypasses, 1 unavailable → 40% (2/5). Test both memory and PostgreSQL adapters and inspect desktop/mobile with Unslop and Hairline.

## Exit evidence

Run full lint, typecheck, build, fixture check, Vitest, simulations and Playwright. Record exit codes separately. Keep genuine model verification separate from deterministic testing. Add a deferred isolated PostgreSQL test proving actual startup, registry approval, pgvector hit isolation, invalidation during a write and dashboard parity. Update README with commands and remaining blockers. Stop before milestone 08.
