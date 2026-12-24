-- Veyra Milestone 04B: team administration, platform ceilings, optimistic versioning, per-key RPM and audit history

ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS owner_user_id text REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS ceiling_token_budget integer CHECK (ceiling_token_budget IS NULL OR ceiling_token_budget >= 0),
  ADD COLUMN IF NOT EXISTS ceiling_micro_inr bigint CHECK (ceiling_micro_inr IS NULL OR ceiling_micro_inr >= 0),
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS rpm_limit integer CHECK (rpm_limit IS NULL OR rpm_limit >= 1);

CREATE TABLE IF NOT EXISTS admin_audit_events (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL,
  actor_login text NOT NULL,
  action text NOT NULL CHECK (action IN ('team_created', 'limits_updated', 'ceilings_updated', 'key_issued', 'key_revoked')),
  summary text NOT NULL,
  before_summary text,
  after_summary text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_audit_team_created_idx
  ON admin_audit_events (team_id, created_at DESC);
