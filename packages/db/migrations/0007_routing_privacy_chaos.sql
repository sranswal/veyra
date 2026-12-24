-- Veyra Milestone 04C: immutable route revision metadata, route pinning on traces, and audit action extensions

ALTER TABLE route_snapshots
  ADD COLUMN IF NOT EXISTS published_by_user_id text REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS published_by_login text,
  ADD COLUMN IF NOT EXISTS rolled_back_from_version integer,
  ADD COLUMN IF NOT EXISTS change_summary text;

ALTER TABLE trace_requests
  ADD COLUMN IF NOT EXISTS route_key text,
  ADD COLUMN IF NOT EXISTS route_version integer;

CREATE INDEX IF NOT EXISTS trace_requests_team_route_started_idx
  ON trace_requests (team_id, route_key, started_at DESC);

-- Extend admin_audit_events action check constraint cleanly for route and blocked-topic mutations.
ALTER TABLE admin_audit_events
  DROP CONSTRAINT IF EXISTS admin_audit_events_action_check;

ALTER TABLE admin_audit_events
  ADD CONSTRAINT admin_audit_events_action_check
  CHECK (action IN (
    'team_created',
    'limits_updated',
    'ceilings_updated',
    'key_issued',
    'key_revoked',
    'route_published',
    'route_rolled_back',
    'blocked_topics_updated'
  ));

-- Add optimistic version counter on teams for team-scoped blocked_topics updates.
ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS blocked_topics_version integer NOT NULL DEFAULT 1;
