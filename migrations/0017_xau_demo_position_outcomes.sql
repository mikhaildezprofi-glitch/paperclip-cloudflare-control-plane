ALTER TABLE xau_demo_orders ADD COLUMN position_id TEXT;
ALTER TABLE xau_demo_orders ADD COLUMN estimated_loss_usd REAL;
ALTER TABLE xau_demo_orders ADD COLUMN net_pnl_usd REAL;
ALTER TABLE xau_demo_orders ADD COLUMN closed_at TEXT;

CREATE INDEX IF NOT EXISTS idx_xau_demo_orders_position_outcome
  ON xau_demo_orders(position_id, closed_at, status);
