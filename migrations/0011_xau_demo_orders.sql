CREATE TABLE IF NOT EXISTS xau_demo_orders (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL UNIQUE REFERENCES xau_ai_signals(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  operation_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('SUBMITTING', 'PENDING', 'CONFIRMED', 'REJECTED', 'FAILED', 'BLOCKED_PERMISSION', 'UNKNOWN')),
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  volume_lots REAL NOT NULL,
  entry_price REAL NOT NULL,
  stop_loss_price REAL NOT NULL,
  take_profit_price REAL NOT NULL,
  error_code INTEGER,
  error_message TEXT,
  request_json TEXT NOT NULL,
  response_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_xau_demo_orders_status ON xau_demo_orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_xau_demo_orders_operation ON xau_demo_orders(operation_id);
