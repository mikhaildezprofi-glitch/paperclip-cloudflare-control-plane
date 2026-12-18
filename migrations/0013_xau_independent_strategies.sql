CREATE TABLE IF NOT EXISTS xau_strategy_state (
  strategy_id TEXT PRIMARY KEY CHECK (strategy_id IN (
    'keltner_squeeze', 'donchian_breakout', 'tick_vwap_breakout', 'rsi_mean_reversion'
  )),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO xau_strategy_state (strategy_id, enabled) VALUES
  ('keltner_squeeze', 1),
  ('donchian_breakout', 1),
  ('tick_vwap_breakout', 1),
  ('rsi_mean_reversion', 1);

CREATE TABLE IF NOT EXISTS xau_strategy_signal_log (
  id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL CHECK (strategy_id IN (
    'keltner_squeeze', 'donchian_breakout', 'tick_vwap_breakout', 'rsi_mean_reversion'
  )),
  candle_time TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL', 'HOLD')),
  entry_price REAL,
  stop_loss_price REAL,
  take_profit_price REAL,
  confidence REAL NOT NULL,
  reward_risk REAL,
  status TEXT NOT NULL DEFAULT 'DETECTED',
  rationale TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(strategy_id, candle_time)
);

CREATE INDEX IF NOT EXISTS idx_xau_strategy_signal_log_created
  ON xau_strategy_signal_log(strategy_id, created_at DESC);
