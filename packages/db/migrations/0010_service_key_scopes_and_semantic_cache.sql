-- Veyra Milestone 07: Service key scopes (06.1 follow-up) & Semantic Cache (pgvector)

-- 1. Persistent least-privilege scopes on api_keys (existing app keys stay unprivileged '[]').
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS key_scopes jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 2. Cache evidence metadata on trace_requests (embeddings are NEVER stored in traces!).
ALTER TABLE trace_requests
  ADD COLUMN IF NOT EXISTS cache_similarity double precision,
  ADD COLUMN IF NOT EXISTS cache_threshold double precision,
  ADD COLUMN IF NOT EXISTS cache_age_ms integer,
  ADD COLUMN IF NOT EXISTS cache_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS cache_reason text,
  ADD COLUMN IF NOT EXISTS cache_source_revision text;

-- 3. Enable pgvector extension when available (pgvector/pgvector:pg16 in docker-compose).
CREATE EXTENSION IF NOT EXISTS vector;

-- 4. Route-scoped revisioned semantic cache policies (default OFF).
CREATE TABLE IF NOT EXISTS route_cache_configs (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  environment text NOT NULL DEFAULT 'sandbox',
  route_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  approved_faq_only boolean NOT NULL DEFAULT true,
  similarity_threshold double precision NOT NULL DEFAULT 0.88 CHECK (similarity_threshold >= 0.5 AND similarity_threshold <= 0.99),
  ttl_seconds integer NOT NULL DEFAULT 3600 CHECK (ttl_seconds >= 1 AND ttl_seconds <= 604800),
  knowledge_revision text NOT NULL DEFAULT 'kb-v1',
  embedding_model_revision text NOT NULL DEFAULT 'Xenova/paraphrase-multilingual-MiniLM-L12-v2@rev1',
  revision integer NOT NULL DEFAULT 1,
  updated_by_login text NOT NULL DEFAULT 'system',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, environment, route_key)
);

-- 5. Partitioned semantic cache entries storing ONLY sanitized approved FAQ answers.
CREATE TABLE IF NOT EXISTS semantic_cache_entries (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  environment text NOT NULL,
  route_key text NOT NULL,
  route_version integer NOT NULL,
  prompt_name text NOT NULL DEFAULT '',
  prompt_version integer NOT NULL DEFAULT 0,
  prompt_digest text NOT NULL DEFAULT '',
  knowledge_revision text NOT NULL,
  embedding_model_revision text NOT NULL,
  locale text NOT NULL DEFAULT 'en',
  model_key text NOT NULL,
  generation_params_digest text NOT NULL,
  effective_context_digest text NOT NULL,
  approved_source_revision text NOT NULL,
  sanitized_question text NOT NULL,
  approved_answer text NOT NULL,
  response_model text NOT NULL,
  embedding vector(384) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  invalidated_at timestamptz
);

CREATE INDEX IF NOT EXISTS semantic_cache_partition_idx
  ON semantic_cache_entries (
    team_id, environment, route_key, route_version,
    prompt_digest, knowledge_revision, embedding_model_revision,
    locale, model_key, generation_params_digest
  )
  WHERE invalidated_at IS NULL;

CREATE INDEX IF NOT EXISTS semantic_cache_expiry_idx
  ON semantic_cache_entries (expires_at)
  WHERE invalidated_at IS NULL;
