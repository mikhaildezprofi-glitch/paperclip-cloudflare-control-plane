ALTER TABLE xau_strategy_signal_log ADD COLUMN ai_signal_id TEXT;
ALTER TABLE xau_strategy_signal_log ADD COLUMN demo_order_id TEXT;
ALTER TABLE xau_strategy_signal_log ADD COLUMN outcome_r REAL;
ALTER TABLE xau_strategy_signal_log ADD COLUMN net_pnl_usd REAL;
ALTER TABLE xau_strategy_signal_log ADD COLUMN closed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_xau_strategy_signal_log_ai_signal ON xau_strategy_signal_log(ai_signal_id);
