-- Veyra Milestone 02 initial schema (repeatable/idempotent)
-- Enables pgvector for future Milestone 07 semantic cache without storing embeddings yet.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS teams (
  id text PRIMARY KEY,
  slug text NOT NULL,
  name text NOT NULL,
  environment text NOT NULL DEFAULT 'local',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS teams_slug_idx ON teams (slug);

CREATE TABLE IF NOT EXISTS api_keys (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE RESTRICT,
  key_prefix text NOT NULL,
  key_digest text NOT NULL,
  label text NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_digest_idx ON api_keys (key_digest);
CREATE INDEX IF NOT EXISTS api_keys_team_idx ON api_keys (team_id);

CREATE TABLE IF NOT EXISTS route_snapshots (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE RESTRICT,
  route_key text NOT NULL DEFAULT 'default',
  version integer NOT NULL,
  default_provider text NOT NULL CHECK (default_provider IN ('openai', 'groq', 'gemini')),
  default_model text NOT NULL,
  allowed_models jsonb NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS route_snapshots_team_route_version_idx
  ON route_snapshots (team_id, route_key, version);
CREATE INDEX IF NOT EXISTS route_snapshots_active_idx
  ON route_snapshots (team_id, is_active);

CREATE TABLE IF NOT EXISTS trace_requests (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE RESTRICT,
  request_id text NOT NULL,
  event_id text NOT NULL,
  route text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('local', 'sandbox', 'staging', 'production')),
  requested_model text NOT NULL,
  routing_policy text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  total_duration_ms integer NOT NULL CHECK (total_duration_ms >= 0),
  gateway_status text NOT NULL CHECK (gateway_status IN ('delivered', 'error', 'interrupted')),
  finish_reason text,
  error_code text,
  streamed boolean NOT NULL DEFAULT false,
  cache_decision text NOT NULL CHECK (cache_decision IN ('hit', 'miss', 'bypassed_tool_call', 'bypassed_pii', 'bypassed_disabled')),
  cache_eligible boolean NOT NULL DEFAULT false,
  redaction_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  prompt_tokens integer CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  total_tokens integer CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cost_micro_inr integer CHECK (cost_micro_inr IS NULL OR cost_micro_inr >= 0),
  usage_pending boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS trace_requests_event_id_idx
  ON trace_requests (event_id);
CREATE INDEX IF NOT EXISTS trace_requests_team_started_idx
  ON trace_requests (team_id, started_at DESC, request_id);

CREATE TABLE IF NOT EXISTS trace_attempts (
  id text PRIMARY KEY,
  team_id text NOT NULL,
  request_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai', 'groq', 'gemini')),
  model text NOT NULL,
  status_code integer NOT NULL,
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  time_to_first_token_ms integer CHECK (time_to_first_token_ms IS NULL OR time_to_first_token_ms >= 0),
  outcome text NOT NULL CHECK (outcome IN ('ok', 'transient_error', 'timeout', 'interrupted', 'client_error')),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trace_attempts_request_fk
    FOREIGN KEY (team_id, request_id)
    REFERENCES trace_requests (team_id, request_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS trace_attempts_team_request_idx
  ON trace_attempts (team_id, request_id);
