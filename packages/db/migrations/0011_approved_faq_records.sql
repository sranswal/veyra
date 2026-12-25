-- Veyra Milestone 07.1: Server-managed approved FAQ records & cache write race protection

CREATE TABLE IF NOT EXISTS approved_faq_records (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  environment text NOT NULL,
  route_key text NOT NULL,
  locale text NOT NULL DEFAULT 'en',
  intent_key text NOT NULL,
  canonical_question text NOT NULL,
  canonical_answer text NOT NULL,
  knowledge_revision text NOT NULL DEFAULT 'kb-v1',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  approved_by_login text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS approved_faq_lookup_idx
  ON approved_faq_records (team_id, environment, route_key, locale, knowledge_revision)
  WHERE status = 'active';

ALTER TABLE semantic_cache_entries
  ADD COLUMN IF NOT EXISTS approved_faq_id text REFERENCES approved_faq_records(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS config_revision integer NOT NULL DEFAULT 1;
