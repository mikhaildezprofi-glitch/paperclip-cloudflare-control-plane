ALTER TABLE xau_ai_signals ADD COLUMN strategy_id TEXT NOT NULL DEFAULT 'legacy';
DROP INDEX IF EXISTS idx_xau_ai_signals_unique_candle;
CREATE UNIQUE INDEX IF NOT EXISTS idx_xau_ai_signals_unique_strategy_candle
  ON xau_ai_signals(instrument, timeframe, candle_time, strategy_id);
