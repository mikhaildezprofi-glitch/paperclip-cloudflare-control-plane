CREATE TABLE IF NOT EXISTS xau_ai_signals (
  id TEXT PRIMARY KEY,
  instrument TEXT NOT NULL DEFAULT 'XAUUSD',
  timeframe TEXT NOT NULL,
  candle_time TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL', 'HOLD')),
  confidence REAL NOT NULL,
  entry_price REAL,
  stop_loss_price REAL,
  take_profit_price REAL,
  primary_json TEXT NOT NULL,
  review_json TEXT NOT NULL,
  consensus INTEGER NOT NULL CHECK (consensus IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'PAPER_PENDING' CHECK (status IN ('PAPER_PENDING', 'PAPER_OPEN', 'PAPER_CLOSED', 'REJECTED')),
  outcome_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_xau_ai_signals_created ON xau_ai_signals(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_xau_ai_signals_status ON xau_ai_signals(status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_xau_ai_signals_unique_candle ON xau_ai_signals(instrument, timeframe, candle_time);
