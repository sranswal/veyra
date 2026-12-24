-- Veyra Milestone 05B: isolated mock orders & refund receipts for the Tomato Refund Resolution Agent

CREATE TABLE IF NOT EXISTS mock_orders (
  session_id text NOT NULL,
  order_id text NOT NULL,
  restaurant_name text NOT NULL,
  item_summary text NOT NULL,
  amount_paise integer NOT NULL CHECK (amount_paise >= 0),
  currency text NOT NULL DEFAULT 'INR',
  status text NOT NULL CHECK (status IN ('delivered', 'preparing', 'cancelled')),
  delivered_at timestamptz,
  scenario_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, order_id)
);

CREATE TABLE IF NOT EXISTS mock_refund_receipts (
  receipt_id text PRIMARY KEY,
  session_id text NOT NULL,
  order_id text NOT NULL,
  amount_paise integer NOT NULL CHECK (amount_paise >= 0),
  currency text NOT NULL DEFAULT 'INR',
  reason text NOT NULL,
  gateway_request_id text,
  tool_call_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, order_id),
  FOREIGN KEY (session_id, order_id)
    REFERENCES mock_orders (session_id, order_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS mock_refund_receipts_session_idx
  ON mock_refund_receipts (session_id, created_at DESC);
