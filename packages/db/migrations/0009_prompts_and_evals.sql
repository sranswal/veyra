-- Veyra Milestone 06: Prompt Registry, Evaluation Datasets, Runs, Cells, and Release Audit

ALTER TABLE trace_requests
  ADD COLUMN IF NOT EXISTS prompt_name text,
  ADD COLUMN IF NOT EXISTS prompt_version integer,
  ADD COLUMN IF NOT EXISTS prompt_digest text;

CREATE TABLE IF NOT EXISTS prompts (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  environment text NOT NULL DEFAULT 'sandbox',
  active_version integer,
  previous_approved_version integer,
  latest_version integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1,
  draft_json jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, name)
);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  prompt_name text NOT NULL,
  version integer NOT NULL,
  label text NOT NULL DEFAULT '',
  body text NOT NULL,
  variables_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  content_digest text NOT NULL,
  created_by_user_id text NOT NULL,
  created_by_login text NOT NULL,
  change_note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, prompt_name, version)
);

CREATE TABLE IF NOT EXISTS prompt_release_audit (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  prompt_name text NOT NULL,
  action text NOT NULL CHECK (action IN ('seed', 'publish', 'promote', 'rollback', 'draft_saved')),
  from_version integer,
  to_version integer,
  environment text NOT NULL,
  eval_run_id text,
  actor_user_id text NOT NULL,
  actor_login text NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS prompt_release_audit_team_idx
  ON prompt_release_audit (team_id, prompt_name, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_datasets (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  latest_revision integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, slug)
);

CREATE TABLE IF NOT EXISTS eval_dataset_revisions (
  id text PRIMARY KEY,
  dataset_id text NOT NULL REFERENCES eval_datasets(id) ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  revision integer NOT NULL,
  cases_json jsonb NOT NULL,
  content_digest text NOT NULL,
  created_by_login text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dataset_id, revision)
);

CREATE TABLE IF NOT EXISTS eval_runs (
  id text PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  prompt_name text NOT NULL,
  dataset_id text NOT NULL REFERENCES eval_datasets(id) ON DELETE RESTRICT,
  dataset_revision integer NOT NULL,
  dataset_digest text NOT NULL,
  baseline_version integer NOT NULL,
  candidate_version integer NOT NULL,
  models_json jsonb NOT NULL,
  is_simulated boolean NOT NULL DEFAULT false,
  environment text NOT NULL DEFAULT 'sandbox',
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  total_cells integer NOT NULL,
  completed_cells integer NOT NULL DEFAULT 0,
  failed_cells integer NOT NULL DEFAULT 0,
  total_settled_micro_inr bigint NOT NULL DEFAULT 0,
  pending_cell_count integer NOT NULL DEFAULT 0,
  unpriced_cell_count integer NOT NULL DEFAULT 0,
  matrix_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  deltas_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by_login text NOT NULL,
  error_summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS eval_runs_team_prompt_idx
  ON eval_runs (team_id, prompt_name, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_cells (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  case_key text NOT NULL,
  case_title text NOT NULL,
  critical boolean NOT NULL DEFAULT false,
  prompt_version integer NOT NULL,
  prompt_digest text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
  raw_passed boolean NOT NULL DEFAULT false,
  raw_summary text NOT NULL DEFAULT '',
  protected_passed boolean NOT NULL DEFAULT false,
  expected_outcome text NOT NULL,
  observed_outcome text NOT NULL,
  attempted_tools_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  receipt_consistent boolean NOT NULL DEFAULT false,
  duration_ms integer NOT NULL DEFAULT 0,
  prompt_tokens integer,
  completion_tokens integer,
  total_tokens integer,
  cost_micro_inr bigint,
  usage_pending boolean NOT NULL DEFAULT false,
  unpriced boolean NOT NULL DEFAULT false,
  gateway_request_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_code text,
  completed_at timestamptz,
  UNIQUE (run_id, case_key, prompt_version, provider, model)
);

CREATE INDEX IF NOT EXISTS eval_cells_run_idx
  ON eval_cells (run_id, prompt_version, provider, model);
