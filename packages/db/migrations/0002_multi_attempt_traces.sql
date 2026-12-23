-- Veyra Milestone 03A: multi-attempt trace cardinality and routing metadata (idempotent)

ALTER TABLE trace_requests
  ADD COLUMN IF NOT EXISTS routing_reason text,
  ADD COLUMN IF NOT EXISTS used_fallback boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS final_provider text CHECK (final_provider IS NULL OR final_provider IN ('openai', 'groq', 'gemini'));

ALTER TABLE trace_attempts
  ADD COLUMN IF NOT EXISTS ordinal integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_fallback boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS synthetic boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS trace_attempts_team_request_ordinal_idx
  ON trace_attempts (team_id, request_id, ordinal ASC, id ASC);
