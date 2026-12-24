-- Veyra Milestone 04A: workspace identities, team memberships, server-side sessions and OAuth state

CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  github_id text UNIQUE,
  login text NOT NULL,
  display_name text NOT NULL,
  global_role text NOT NULL DEFAULT 'unassigned'
    CHECK (global_role IN ('platform_operator', 'aggregate_viewer', 'unassigned')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS team_memberships (
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('team_owner', 'team_engineer', 'aggregate_viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, team_id)
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  session_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  auth_source text NOT NULL CHECK (auth_source IN ('github_oauth', 'simulation', 'loopback_dev')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions (user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash text PRIMARY KEY,
  redirect_to text NOT NULL DEFAULT '/overview',
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
