import { randomUUID } from "node:crypto";
import {
  PINNED_EMBEDDING_MODEL_REVISION,
  cosineSimilarity,
  evaluatePairSafety,
  normalizeVector,
  type ApprovedFaqRecord,
  type RouteCacheConfig,
  type SemanticCacheEntry,
  type SemanticCachePartitionKey,
} from "@veyra/contracts";
import type { Pool } from "pg";

export interface CacheLookupResult {
  outcome: "hit" | "miss" | "rejected_safety" | "below_threshold" | "source_revoked";
  entry: SemanticCacheEntry | null;
  similarity: number | null;
  threshold: number;
  ageMs: number | null;
  reason: string;
}

export interface ApprovedFaqMatchInput {
  teamId: string;
  environment: RouteCacheConfig["environment"];
  routeKey: string;
  locale: "en" | "hi" | "mixed";
  knowledgeRevision: string;
  answerText: string;
}

export interface SemanticCacheStore {
  getConfig(
    teamId: string,
    environment: RouteCacheConfig["environment"],
    routeKey: string,
  ): Promise<RouteCacheConfig | null>;
  upsertConfig(input: {
    teamId: string;
    environment: RouteCacheConfig["environment"];
    routeKey: string;
    enabled: boolean;
    approvedFaqOnly?: boolean;
    similarityThreshold: number;
    ttlSeconds: number;
    knowledgeRevision?: string;
    embeddingModelRevision?: string;
    expectedRevision?: number;
    actorLogin: string;
  }): Promise<RouteCacheConfig>;
  upsertApprovedFaq(input: {
    id?: string;
    teamId: string;
    environment: RouteCacheConfig["environment"];
    routeKey: string;
    locale: "en" | "hi" | "mixed";
    intentKey: string;
    canonicalQuestion: string;
    canonicalAnswer: string;
    knowledgeRevision: string;
    actorLogin: string;
  }): Promise<ApprovedFaqRecord>;
  revokeApprovedFaq(input: {
    teamId: string;
    faqId: string;
    nowMs: number;
  }): Promise<{ revoked: boolean; invalidatedCacheEntries: number }>;
  listApprovedFaqs(
    teamId: string,
    environment: RouteCacheConfig["environment"],
    routeKey?: string,
  ): Promise<ApprovedFaqRecord[]>;
  /** Exact canonical text verification against an active approved FAQ record. */
  findApprovedFaqForAnswer(input: ApprovedFaqMatchInput): Promise<ApprovedFaqRecord | null>;
  lookup(input: {
    partition: SemanticCachePartitionKey;
    question: string;
    embedding: readonly number[];
    threshold: number;
    nowMs: number;
  }): Promise<CacheLookupResult>;
  /** Returns null if rejected (missing approvedFaqId, stale configRevision, or revoked FAQ). */
  store(
    entry: Omit<SemanticCacheEntry, "id" | "invalidatedAtMs">,
  ): Promise<SemanticCacheEntry | null>;
  invalidate(input: {
    teamId: string;
    environment?: RouteCacheConfig["environment"];
    routeKey?: string;
    nowMs: number;
  }): Promise<{ invalidatedCount: number }>;
}

function partitionsMatch(
  a: SemanticCachePartitionKey,
  b: SemanticCachePartitionKey,
): boolean {
  return (
    a.teamId === b.teamId &&
    a.environment === b.environment &&
    a.routeKey === b.routeKey &&
    a.routeVersion === b.routeVersion &&
    a.promptName === b.promptName &&
    a.promptVersion === b.promptVersion &&
    a.promptDigest === b.promptDigest &&
    a.knowledgeRevision === b.knowledgeRevision &&
    a.embeddingModelRevision === b.embeddingModelRevision &&
    a.locale === b.locale &&
    a.modelKey === b.modelKey &&
    a.generationParamsDigest === b.generationParamsDigest &&
    a.effectiveContextDigest === b.effectiveContextDigest
  );
}

/**
 * Isolated in-memory vector cache store enforcing:
 *   - Server-managed approved FAQ verification on BOTH write and hit
 *   - Strict tenant/route/prompt/knowledge/model/locale/generation partitioning
 *   - Config revision check on write to block concurrent stale resurrection
 *   - TTL at lookup and pair-level safety guards
 */
export function createMemorySemanticCacheStore(
  initialConfigs: readonly RouteCacheConfig[] = [],
  initialFaqs: readonly ApprovedFaqRecord[] = [],
): SemanticCacheStore {
  const configs = new Map<string, RouteCacheConfig>();
  const faqs = new Map<string, ApprovedFaqRecord>();
  const entries: SemanticCacheEntry[] = [];

  const cfgKey = (teamId: string, env: string, routeKey: string) =>
    `${teamId}::${env}::${routeKey}`;

  for (const c of initialConfigs) {
    configs.set(cfgKey(c.teamId, c.environment, c.routeKey), { ...c });
  }
  for (const f of initialFaqs) {
    faqs.set(f.id, { ...f });
  }

  return {
    getConfig(teamId, environment, routeKey) {
      const c = configs.get(cfgKey(teamId, environment, routeKey));
      return Promise.resolve(c ? { ...c } : null);
    },

    upsertConfig(input) {
      const k = cfgKey(input.teamId, input.environment, input.routeKey);
      const prev = configs.get(k);
      if (
        input.expectedRevision !== undefined &&
        prev !== undefined &&
        prev.revision !== input.expectedRevision
      ) {
        return Promise.reject(
          new Error(
            `Stale cache config revision (${input.expectedRevision}); current is ${prev.revision}.`,
          ),
        );
      }
      const next: RouteCacheConfig = {
        teamId: input.teamId,
        environment: input.environment,
        routeKey: input.routeKey,
        enabled: input.enabled,
        approvedFaqOnly: input.approvedFaqOnly ?? true,
        similarityThreshold: Math.min(0.99, Math.max(0.5, input.similarityThreshold)),
        ttlSeconds: Math.min(604_800, Math.max(1, Math.round(input.ttlSeconds))),
        knowledgeRevision: input.knowledgeRevision ?? prev?.knowledgeRevision ?? "kb-v1",
        embeddingModelRevision:
          input.embeddingModelRevision ??
          prev?.embeddingModelRevision ??
          PINNED_EMBEDDING_MODEL_REVISION,
        revision: (prev?.revision ?? 0) + 1,
        updatedByLogin: input.actorLogin,
        updatedAtIso: new Date().toISOString(),
      };
      configs.set(k, next);
      if (prev) {
        const nowMs = Date.now();
        for (const e of entries) {
          if (
            e.invalidatedAtMs === null &&
            e.partition.teamId === input.teamId &&
            e.partition.environment === input.environment &&
            e.partition.routeKey === input.routeKey
          ) {
            e.invalidatedAtMs = nowMs;
          }
        }
      }
      return Promise.resolve({ ...next });
    },

    upsertApprovedFaq(input) {
      const id = input.id ?? `faq_${randomUUID().slice(0, 10)}`;
      const ts = new Date().toISOString();
      const prev = faqs.get(id);
      const rec: ApprovedFaqRecord = {
        id,
        teamId: input.teamId,
        environment: input.environment,
        routeKey: input.routeKey.toLowerCase(),
        locale: input.locale,
        intentKey: input.intentKey,
        canonicalQuestion: input.canonicalQuestion.trim(),
        canonicalAnswer: input.canonicalAnswer.trim(),
        knowledgeRevision: input.knowledgeRevision,
        status: "active",
        approvedByLogin: input.actorLogin,
        createdAtIso: prev?.createdAtIso ?? ts,
        updatedAtIso: ts,
      };
      faqs.set(id, rec);
      return Promise.resolve({ ...rec });
    },

    revokeApprovedFaq(input) {
      const rec = faqs.get(input.faqId);
      if (!rec || rec.teamId !== input.teamId) {
        return Promise.resolve({ revoked: false, invalidatedCacheEntries: 0 });
      }
      rec.status = "revoked";
      rec.updatedAtIso = new Date(input.nowMs).toISOString();
      let invalidated = 0;
      for (const e of entries) {
        if (e.invalidatedAtMs === null && e.approvedFaqId === input.faqId) {
          e.invalidatedAtMs = input.nowMs;
          invalidated += 1;
        }
      }
      return Promise.resolve({ revoked: true, invalidatedCacheEntries: invalidated });
    },

    listApprovedFaqs(teamId, environment, routeKey) {
      return Promise.resolve(
        Array.from(faqs.values())
          .filter(
            (f) =>
              f.teamId === teamId &&
              f.environment === environment &&
              (!routeKey || f.routeKey === routeKey.toLowerCase()),
          )
          .map((f) => ({ ...f })),
      );
    },

    findApprovedFaqForAnswer(input) {
      const normalized = input.answerText.trim();
      for (const f of faqs.values()) {
        if (
          f.status === "active" &&
          f.teamId === input.teamId &&
          f.environment === input.environment &&
          f.routeKey === input.routeKey.toLowerCase() &&
          f.locale === input.locale &&
          f.knowledgeRevision === input.knowledgeRevision &&
          f.canonicalAnswer === normalized
        ) {
          return Promise.resolve({ ...f });
        }
      }
      return Promise.resolve(null);
    },

    lookup(input) {
      const queryVec = normalizeVector(input.embedding);
      const candidates = entries.filter(
        (e) =>
          e.invalidatedAtMs === null &&
          e.expiresAtMs > input.nowMs &&
          Boolean(e.approvedFaqId) &&
          partitionsMatch(e.partition, input.partition),
      );
      if (candidates.length === 0) {
        return Promise.resolve({
          outcome: "miss",
          entry: null,
          similarity: null,
          threshold: input.threshold,
          ageMs: null,
          reason: "No unexpired approved entries in this tenant/route/revision partition.",
        });
      }

      let bestEntry: SemanticCacheEntry | null = null;
      let bestSim = -1;
      for (const cand of candidates) {
        const sim = cosineSimilarity(queryVec, cand.embedding);
        if (sim > bestSim) {
          bestSim = sim;
          bestEntry = cand;
        }
      }

      if (!bestEntry || bestSim < input.threshold) {
        return Promise.resolve({
          outcome: "below_threshold",
          entry: null,
          similarity: bestSim >= 0 ? Number(bestSim.toFixed(4)) : null,
          threshold: input.threshold,
          ageMs: null,
          reason: `Top cosine similarity (${bestSim.toFixed(3)}) below threshold (${input.threshold.toFixed(2)}).`,
        });
      }

      // Recheck active approved FAQ record on EVERY hit!
      const faq = bestEntry.approvedFaqId ? faqs.get(bestEntry.approvedFaqId) : null;
      if (
        !faq ||
        faq.status !== "active" ||
        faq.knowledgeRevision !== input.partition.knowledgeRevision ||
        faq.canonicalAnswer !== bestEntry.approvedAnswer
      ) {
        bestEntry.invalidatedAtMs = input.nowMs;
        return Promise.resolve({
          outcome: "source_revoked",
          entry: null,
          similarity: Number(bestSim.toFixed(4)),
          threshold: input.threshold,
          ageMs: Math.max(0, input.nowMs - bestEntry.createdAtMs),
          reason: "Approved FAQ source record is revoked or superseded.",
        });
      }

      const safety = evaluatePairSafety(input.question, bestEntry.sanitizedQuestion);
      if (!safety.safe) {
        return Promise.resolve({
          outcome: "rejected_safety",
          entry: null,
          similarity: Number(bestSim.toFixed(4)),
          threshold: input.threshold,
          ageMs: Math.max(0, input.nowMs - bestEntry.createdAtMs),
          reason: `High-similarity match (${bestSim.toFixed(3)}) rejected by safety guard: ${safety.reason}`,
        });
      }

      return Promise.resolve({
        outcome: "hit",
        entry: { ...bestEntry },
        similarity: Number(bestSim.toFixed(4)),
        threshold: input.threshold,
        ageMs: Math.max(0, input.nowMs - bestEntry.createdAtMs),
        reason: `Approved FAQ cache hit (${bestSim.toFixed(3)} >= ${input.threshold.toFixed(2)}).`,
      });
    },

    store(partial) {
      // NEVER cache unapproved answers or stale writes after invalidation/config change!
      if (!partial.approvedFaqId) return Promise.resolve(null);
      const faq = faqs.get(partial.approvedFaqId);
      if (!faq || faq.status !== "active" || faq.canonicalAnswer !== partial.approvedAnswer.trim()) {
        return Promise.resolve(null);
      }
      const cfg = configs.get(
        cfgKey(partial.partition.teamId, partial.partition.environment, partial.partition.routeKey),
      );
      if (
        !cfg ||
        !cfg.enabled ||
        (partial.configRevision !== undefined && cfg.revision !== partial.configRevision)
      ) {
        return Promise.resolve(null);
      }
      const entry: SemanticCacheEntry = {
        ...partial,
        id: `sce_${randomUUID().slice(0, 12)}`,
        embedding: normalizeVector(partial.embedding),
        invalidatedAtMs: null,
      };
      entries.push(entry);
      if (entries.length > 2000) entries.shift();
      return Promise.resolve({ ...entry });
    },

    invalidate(input) {
      let count = 0;
      for (const e of entries) {
        if (e.invalidatedAtMs !== null) continue;
        if (e.partition.teamId !== input.teamId) continue;
        if (input.environment && e.partition.environment !== input.environment) continue;
        if (input.routeKey && e.partition.routeKey !== input.routeKey) continue;
        e.invalidatedAtMs = input.nowMs;
        count += 1;
      }
      return Promise.resolve({ invalidatedCount: count });
    },
  };
}

interface PgCacheCfgRow {
  team_id: string;
  environment: RouteCacheConfig["environment"];
  route_key: string;
  enabled: boolean;
  approved_faq_only: boolean;
  similarity_threshold: number;
  ttl_seconds: number;
  knowledge_revision: string;
  embedding_model_revision: string;
  revision: number;
  updated_by_login: string;
  updated_at: Date | string;
}

interface PgApprovedFaqRow {
  id: string;
  team_id: string;
  environment: RouteCacheConfig["environment"];
  route_key: string;
  locale: "en" | "hi" | "mixed";
  intent_key: string;
  canonical_question: string;
  canonical_answer: string;
  knowledge_revision: string;
  status: "active" | "revoked";
  approved_by_login: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PgCacheLookupRow {
  id: string;
  team_id: string;
  environment: RouteCacheConfig["environment"];
  route_key: string;
  route_version: number;
  prompt_name: string;
  prompt_version: number;
  prompt_digest: string;
  knowledge_revision: string;
  embedding_model_revision: string;
  locale: SemanticCachePartitionKey["locale"];
  model_key: string;
  generation_params_digest: string;
  effective_context_digest: string;
  approved_faq_id: string | null;
  config_revision: number;
  approved_source_revision: string;
  sanitized_question: string;
  approved_answer: string;
  response_model: string;
  created_at: Date | string;
  expires_at: Date | string;
  similarity: number;
  faq_status: "active" | "revoked" | null;
  faq_canonical_answer: string | null;
  faq_knowledge_revision: string | null;
}

function toVectorLiteral(vec: readonly number[]): string {
  return `[${normalizeVector(vec)
    .map((n) => (Number.isFinite(n) ? n.toFixed(7) : "0"))
    .join(",")}]`;
}

function rowToFaq(r: PgApprovedFaqRow): ApprovedFaqRecord {
  return {
    id: r.id,
    teamId: r.team_id,
    environment: r.environment,
    routeKey: r.route_key,
    locale: r.locale,
    intentKey: r.intent_key,
    canonicalQuestion: r.canonical_question,
    canonicalAnswer: r.canonical_answer,
    knowledgeRevision: r.knowledge_revision,
    status: r.status,
    approvedByLogin: r.approved_by_login,
    createdAtIso: r.created_at instanceof Date ? r.created_at.toISOString() : new Date(r.created_at).toISOString(),
    updatedAtIso: r.updated_at instanceof Date ? r.updated_at.toISOString() : new Date(r.updated_at).toISOString(),
  };
}

/**
 * Production PostgreSQL pgvector SemanticCacheStore using migrations 0010 & 0011.
 * Joins approved_faq_records strictly on hit & locks route_cache_configs revision on write.
 */
export function createPgSemanticCacheStore(pool: Pool): SemanticCacheStore {
  const rowToCfg = (r: PgCacheCfgRow): RouteCacheConfig => ({
    teamId: r.team_id,
    environment: r.environment,
    routeKey: r.route_key,
    enabled: r.enabled,
    approvedFaqOnly: r.approved_faq_only,
    similarityThreshold: r.similarity_threshold,
    ttlSeconds: r.ttl_seconds,
    knowledgeRevision: r.knowledge_revision,
    embeddingModelRevision: r.embedding_model_revision,
    revision: r.revision,
    updatedByLogin: r.updated_by_login,
    updatedAtIso:
      r.updated_at instanceof Date ? r.updated_at.toISOString() : new Date(r.updated_at).toISOString(),
  });

  return {
    async getConfig(teamId, environment, routeKey) {
      const res = await pool.query<PgCacheCfgRow>(
        `SELECT * FROM route_cache_configs WHERE team_id = $1 AND environment = $2 AND route_key = $3`,
        [teamId, environment, routeKey],
      );
      return res.rows[0] ? rowToCfg(res.rows[0]) : null;
    },

    async upsertConfig(input) {
      const res = await pool.query<PgCacheCfgRow>(
        `INSERT INTO route_cache_configs (team_id, environment, route_key, enabled, approved_faq_only, similarity_threshold, ttl_seconds, knowledge_revision, embedding_model_revision, revision, updated_by_login, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,now())
         ON CONFLICT (team_id, environment, route_key) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           approved_faq_only = EXCLUDED.approved_faq_only,
           similarity_threshold = EXCLUDED.similarity_threshold,
           ttl_seconds = EXCLUDED.ttl_seconds,
           knowledge_revision = EXCLUDED.knowledge_revision,
           embedding_model_revision = EXCLUDED.embedding_model_revision,
           revision = route_cache_configs.revision + 1,
           updated_by_login = EXCLUDED.updated_by_login,
           updated_at = now()
         RETURNING *`,
        [
          input.teamId,
          input.environment,
          input.routeKey,
          input.enabled,
          input.approvedFaqOnly ?? true,
          input.similarityThreshold,
          input.ttlSeconds,
          input.knowledgeRevision ?? "kb-v1",
          input.embeddingModelRevision ?? PINNED_EMBEDDING_MODEL_REVISION,
          input.actorLogin,
        ],
      );
      await pool.query(
        `UPDATE semantic_cache_entries SET invalidated_at = now()
         WHERE team_id = $1 AND environment = $2 AND route_key = $3 AND invalidated_at IS NULL`,
        [input.teamId, input.environment, input.routeKey],
      );
      const row = res.rows[0];
      if (!row) throw new Error("Failed to upsert route cache config.");
      return rowToCfg(row);
    },

    async upsertApprovedFaq(input) {
      const id = input.id ?? `faq_${randomUUID().slice(0, 10)}`;
      const res = await pool.query<PgApprovedFaqRow>(
        `INSERT INTO approved_faq_records (id, team_id, environment, route_key, locale, intent_key, canonical_question, canonical_answer, knowledge_revision, status, approved_by_login, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,now())
         ON CONFLICT (id) DO UPDATE SET
           canonical_question = EXCLUDED.canonical_question,
           canonical_answer = EXCLUDED.canonical_answer,
           knowledge_revision = EXCLUDED.knowledge_revision,
           status = 'active',
           approved_by_login = EXCLUDED.approved_by_login,
           updated_at = now()
         RETURNING *`,
        [
          id, input.teamId, input.environment, input.routeKey.toLowerCase(),
          input.locale, input.intentKey, input.canonicalQuestion.trim(),
          input.canonicalAnswer.trim(), input.knowledgeRevision, input.actorLogin,
        ],
      );
      const row = res.rows[0];
      if (!row) throw new Error("Failed to persist approved FAQ record.");
      return rowToFaq(row);
    },

    async revokeApprovedFaq(input) {
      const r1 = await pool.query(
        `UPDATE approved_faq_records SET status = 'revoked', updated_at = to_timestamp($3::double precision / 1000.0)
         WHERE id = $1 AND team_id = $2`,
        [input.faqId, input.teamId, input.nowMs],
      );
      const r2 = await pool.query(
        `UPDATE semantic_cache_entries SET invalidated_at = to_timestamp($3::double precision / 1000.0)
         WHERE approved_faq_id = $1 AND team_id = $2 AND invalidated_at IS NULL`,
        [input.faqId, input.teamId, input.nowMs],
      );
      return {
        revoked: (r1.rowCount ?? 0) > 0,
        invalidatedCacheEntries: r2.rowCount ?? 0,
      };
    },

    async listApprovedFaqs(teamId, environment, routeKey) {
      const res = await pool.query<PgApprovedFaqRow>(
        `SELECT * FROM approved_faq_records
         WHERE team_id = $1 AND environment = $2 AND ($3::text IS NULL OR route_key = $3)
         ORDER BY updated_at DESC`,
        [teamId, environment, routeKey ? routeKey.toLowerCase() : null],
      );
      return res.rows.map(rowToFaq);
    },

    async findApprovedFaqForAnswer(input) {
      const res = await pool.query<PgApprovedFaqRow>(
        `SELECT * FROM approved_faq_records
         WHERE team_id = $1 AND environment = $2 AND route_key = $3
           AND locale = $4 AND knowledge_revision = $5 AND status = 'active'
           AND canonical_answer = $6
         LIMIT 1`,
        [
          input.teamId, input.environment, input.routeKey.toLowerCase(),
          input.locale, input.knowledgeRevision, input.answerText.trim(),
        ],
      );
      return res.rows[0] ? rowToFaq(res.rows[0]) : null;
    },

    async lookup(input) {
      const vecLit = toVectorLiteral(input.embedding);
      const p = input.partition;
      const res = await pool.query<PgCacheLookupRow>(
        `SELECT e.*, (1 - (e.embedding <=> $1::vector)) AS similarity,
                f.status AS faq_status, f.canonical_answer AS faq_canonical_answer,
                f.knowledge_revision AS faq_knowledge_revision
         FROM semantic_cache_entries e
         LEFT JOIN approved_faq_records f ON f.id = e.approved_faq_id
         WHERE e.invalidated_at IS NULL
           AND e.approved_faq_id IS NOT NULL
           AND e.expires_at > to_timestamp($2::double precision / 1000.0)
           AND e.team_id = $3
           AND e.environment = $4
           AND e.route_key = $5
           AND e.route_version = $6
           AND e.prompt_digest = $7
           AND e.knowledge_revision = $8
           AND e.embedding_model_revision = $9
           AND e.locale = $10
           AND e.model_key = $11
           AND e.generation_params_digest = $12
           AND e.effective_context_digest = $13
         ORDER BY e.embedding <=> $1::vector ASC
         LIMIT 1`,
        [
          vecLit, input.nowMs, p.teamId, p.environment, p.routeKey, p.routeVersion,
          p.promptDigest, p.knowledgeRevision, p.embeddingModelRevision,
          p.locale, p.modelKey, p.generationParamsDigest, p.effectiveContextDigest,
        ],
      );
      const top = res.rows[0];
      if (!top) {
        return {
          outcome: "miss",
          entry: null,
          similarity: null,
          threshold: input.threshold,
          ageMs: null,
          reason: "No unexpired approved entries in this tenant/route/revision partition.",
        };
      }
      const sim = top.similarity;
      const createdMs = top.created_at instanceof Date ? top.created_at.getTime() : Date.parse(top.created_at);
      const expiresMs = top.expires_at instanceof Date ? top.expires_at.getTime() : Date.parse(top.expires_at);
      if (sim < input.threshold) {
        return {
          outcome: "below_threshold",
          entry: null,
          similarity: Number(sim.toFixed(4)),
          threshold: input.threshold,
          ageMs: null,
          reason: `Top cosine similarity (${sim.toFixed(3)}) below threshold (${input.threshold.toFixed(2)}).`,
        };
      }
      if (
        top.faq_status !== "active" ||
        top.faq_knowledge_revision !== p.knowledgeRevision ||
        top.faq_canonical_answer !== top.approved_answer
      ) {
        return {
          outcome: "source_revoked",
          entry: null,
          similarity: Number(sim.toFixed(4)),
          threshold: input.threshold,
          ageMs: Math.max(0, input.nowMs - createdMs),
          reason: "Approved FAQ source record is revoked or superseded.",
        };
      }
      const safety = evaluatePairSafety(input.question, top.sanitized_question);
      if (!safety.safe) {
        return {
          outcome: "rejected_safety",
          entry: null,
          similarity: Number(sim.toFixed(4)),
          threshold: input.threshold,
          ageMs: Math.max(0, input.nowMs - createdMs),
          reason: `High-similarity match (${sim.toFixed(3)}) rejected by safety guard: ${safety.reason}`,
        };
      }
      return {
        outcome: "hit",
        similarity: Number(sim.toFixed(4)),
        threshold: input.threshold,
        ageMs: Math.max(0, input.nowMs - createdMs),
        reason: `Approved FAQ cache hit (${sim.toFixed(3)} >= ${input.threshold.toFixed(2)}).`,
        entry: {
          id: top.id,
          partition: p,
          approvedFaqId: top.approved_faq_id,
          configRevision: top.config_revision,
          approvedSourceRevision: top.approved_source_revision,
          sanitizedQuestion: top.sanitized_question,
          approvedAnswer: top.approved_answer,
          responseModel: top.response_model,
          embedding: [],
          createdAtMs: createdMs,
          expiresAtMs: expiresMs,
          invalidatedAtMs: null,
        },
      };
    },

    async store(partial) {
      if (!partial.approvedFaqId) return null;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const cfgRes = await client.query<PgCacheCfgRow>(
          `SELECT * FROM route_cache_configs WHERE team_id = $1 AND environment = $2 AND route_key = $3 FOR SHARE`,
          [partial.partition.teamId, partial.partition.environment, partial.partition.routeKey],
        );
        const cfg = cfgRes.rows[0];
        if (
          !cfg ||
          !cfg.enabled ||
          (partial.configRevision !== undefined && cfg.revision !== partial.configRevision)
        ) {
          await client.query("ROLLBACK");
          return null;
        }
        const faqRes = await client.query<PgApprovedFaqRow>(
          `SELECT * FROM approved_faq_records WHERE id = $1 AND status = 'active' FOR SHARE`,
          [partial.approvedFaqId],
        );
        const faq = faqRes.rows[0];
        if (!faq || faq.canonical_answer !== partial.approvedAnswer.trim()) {
          await client.query("ROLLBACK");
          return null;
        }
        const id = `sce_${randomUUID().slice(0, 12)}`;
        const p = partial.partition;
        await client.query(
          `INSERT INTO semantic_cache_entries (
             id, team_id, environment, route_key, route_version,
             prompt_name, prompt_version, prompt_digest,
             knowledge_revision, embedding_model_revision, locale,
             model_key, generation_params_digest, effective_context_digest,
             approved_faq_id, config_revision,
             approved_source_revision, sanitized_question, approved_answer,
             response_model, embedding, expires_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::vector,
             to_timestamp($22::double precision / 1000.0)
           )`,
          [
            id, p.teamId, p.environment, p.routeKey, p.routeVersion,
            p.promptName, p.promptVersion, p.promptDigest,
            p.knowledgeRevision, p.embeddingModelRevision, p.locale,
            p.modelKey, p.generationParamsDigest, p.effectiveContextDigest,
            partial.approvedFaqId, cfg.revision,
            partial.approvedSourceRevision, partial.sanitizedQuestion,
            partial.approvedAnswer, partial.responseModel,
            toVectorLiteral(partial.embedding), partial.expiresAtMs,
          ],
        );
        await client.query("COMMIT");
        return { ...partial, id, invalidatedAtMs: null };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async invalidate(input) {
      const clauses = ["team_id = $1", "invalidated_at IS NULL"];
      const params: unknown[] = [input.teamId];
      if (input.environment) {
        params.push(input.environment);
        clauses.push(`environment = $${params.length}`);
      }
      if (input.routeKey) {
        params.push(input.routeKey);
        clauses.push(`route_key = $${params.length}`);
      }
      const res = await pool.query(
        `UPDATE semantic_cache_entries SET invalidated_at = to_timestamp($${params.length + 1}::double precision / 1000.0)
         WHERE ${clauses.join(" AND ")}`,
        [...params, input.nowMs],
      );
      return { invalidatedCount: res.rowCount ?? 0 };
    },
  };
}
