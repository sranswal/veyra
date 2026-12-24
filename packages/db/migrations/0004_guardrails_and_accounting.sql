-- Veyra Milestone 03C: per-attempt budget reservations, pending reconciliation, guardrails and validation traces

-- Allow multiple independent budget reservations per external request (retries, fallbacks, schema repair).
DROP INDEX IF EXISTS budget_reservations_request_idx;

ALTER TABLE budget_reservations
  ADD COLUMN IF NOT EXISTS attempt_id text,
  ADD COLUMN IF NOT EXISTS attempt_kind text NOT NULL DEFAULT 'primary'
    CHECK (attempt_kind IN ('primary', 'retry', 'fallback', 'repair')),
  ADD COLUMN IF NOT EXISTS price_revision_id text REFERENCES price_revisions (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS fx_revision text;

CREATE INDEX IF NOT EXISTS budget_reservations_request_lookup_idx
  ON budget_reservations (team_id, request_id);

CREATE UNIQUE INDEX IF NOT EXISTS budget_reservations_attempt_idx
  ON budget_reservations (attempt_id)
  WHERE attempt_id IS NOT NULL;

-- Track attempt semantic role and idempotent reconciliation metadata on usage_attempts.
ALTER TABLE usage_attempts
  ADD COLUMN IF NOT EXISTS attempt_kind text NOT NULL DEFAULT 'primary'
    CHECK (attempt_kind IN ('primary', 'retry', 'fallback', 'repair')),
  ADD COLUMN IF NOT EXISTS reconciled_at timestamptz,
  ADD COLUMN IF NOT EXISTS reconciliation_note text;

-- Guardrail, schema validation and repair telemetry on traces.
ALTER TABLE trace_requests
  ADD COLUMN IF NOT EXISTS policy_decision text
    CHECK (policy_decision IS NULL OR policy_decision IN ('allowed', 'blocked_topic')),
  ADD COLUMN IF NOT EXISTS policy_code text,
  ADD COLUMN IF NOT EXISTS schema_validation_status text
    CHECK (
      schema_validation_status IS NULL OR
      schema_validation_status IN (
        'not_requested',
        'valid',
        'invalid_repaired',
        'invalid_failed',
        'refused',
        'interrupted',
        'skipped_error'
      )
    ),
  ADD COLUMN IF NOT EXISTS repair_attempted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS repair_cost_micro_inr integer CHECK (repair_cost_micro_inr IS NULL OR repair_cost_micro_inr >= 0),
  ADD COLUMN IF NOT EXISTS repair_duration_ms integer CHECK (repair_duration_ms IS NULL OR repair_duration_ms >= 0),
  ADD COLUMN IF NOT EXISTS final_validation_status text
    CHECK (
      final_validation_status IS NULL OR
      final_validation_status IN (
        'not_requested',
        'valid',
        'invalid',
        'refused',
        'interrupted',
        'skipped'
      )
    );

ALTER TABLE trace_attempts
  ADD COLUMN IF NOT EXISTS attempt_kind text
    CHECK (attempt_kind IS NULL OR attempt_kind IN ('primary', 'retry', 'fallback', 'repair'));
