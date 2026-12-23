-- Veyra Milestone 03B: team limits, price revisions, budget periods, reservations and immutable usage ledger

ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS rpm_limit integer CHECK (rpm_limit IS NULL OR rpm_limit >= 1),
  ADD COLUMN IF NOT EXISTS token_budget integer CHECK (token_budget IS NULL OR token_budget >= 0),
  ADD COLUMN IF NOT EXISTS budget_micro_inr bigint CHECK (budget_micro_inr IS NULL OR budget_micro_inr >= 0),
  ADD COLUMN IF NOT EXISTS blocked_topics jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS is_eval_team boolean NOT NULL DEFAULT false;

ALTER TABLE route_snapshots
  ADD COLUMN IF NOT EXISTS policy text NOT NULL DEFAULT 'default'
    CHECK (policy IN ('default', 'cheapest', 'fastest', 'best_quality'));

CREATE TABLE IF NOT EXISTS price_revisions (
  id text PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('openai', 'groq', 'gemini')),
  model text NOT NULL,
  prompt_micro_inr_per_1k integer NOT NULL CHECK (prompt_micro_inr_per_1k >= 0),
  completion_micro_inr_per_1k integer NOT NULL CHECK (completion_micro_inr_per_1k >= 0),
  fx_revision text NOT NULL,
  effective_from timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS price_revisions_lookup_idx
  ON price_revisions (provider, model, effective_from DESC);

CREATE TABLE IF NOT EXISTS team_budget_periods (
  team_id text NOT NULL REFERENCES teams (id) ON DELETE RESTRICT,
  period_key text NOT NULL,
  reset_at timestamptz NOT NULL,
  token_limit integer CHECK (token_limit IS NULL OR token_limit >= 0),
  micro_inr_limit bigint CHECK (micro_inr_limit IS NULL OR micro_inr_limit >= 0),
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  spent_tokens bigint NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
  reserved_micro_inr bigint NOT NULL DEFAULT 0 CHECK (reserved_micro_inr >= 0),
  spent_micro_inr bigint NOT NULL DEFAULT 0 CHECK (spent_micro_inr >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, period_key)
);

CREATE TABLE IF NOT EXISTS budget_reservations (
  id text PRIMARY KEY,
  team_id text NOT NULL,
  request_id text NOT NULL,
  period_key text NOT NULL,
  reserved_tokens bigint NOT NULL CHECK (reserved_tokens >= 0),
  reserved_micro_inr bigint NOT NULL CHECK (reserved_micro_inr >= 0),
  settled_tokens bigint NOT NULL DEFAULT 0 CHECK (settled_tokens >= 0),
  settled_micro_inr bigint NOT NULL DEFAULT 0 CHECK (settled_micro_inr >= 0),
  status text NOT NULL CHECK (status IN ('open', 'settled', 'released', 'pending_hold')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT budget_reservations_period_fk
    FOREIGN KEY (team_id, period_key)
    REFERENCES team_budget_periods (team_id, period_key)
    ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS budget_reservations_request_idx
  ON budget_reservations (team_id, request_id);

CREATE TABLE IF NOT EXISTS usage_attempts (
  attempt_id text PRIMARY KEY,
  reservation_id text REFERENCES budget_reservations (id) ON DELETE RESTRICT,
  team_id text NOT NULL REFERENCES teams (id) ON DELETE RESTRICT,
  request_id text NOT NULL,
  period_key text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai', 'groq', 'gemini')),
  model text NOT NULL,
  price_revision_id text REFERENCES price_revisions (id) ON DELETE RESTRICT,
  fx_revision text,
  prompt_tokens integer CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  total_tokens integer CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cost_micro_inr bigint CHECK (cost_micro_inr IS NULL OR cost_micro_inr >= 0),
  status text NOT NULL CHECK (status IN ('settled', 'pending', 'unpriced', 'not_billable')),
  overage_flagged boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_attempts_team_period_idx
  ON usage_attempts (team_id, period_key);

-- Trace cost status and limit denial metadata
ALTER TABLE trace_requests
  ADD COLUMN IF NOT EXISTS cost_status text NOT NULL DEFAULT 'pending'
    CHECK (cost_status IN ('settled', 'pending', 'unpriced', 'confirmed_zero')),
  ADD COLUMN IF NOT EXISTS limit_reset_at timestamptz;
