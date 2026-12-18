ALTER TABLE xau_ai_usage_daily ADD COLUMN tracked_reserved_neurons INTEGER NOT NULL DEFAULT 0;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_limit_requests INTEGER;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_remaining_requests INTEGER;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_limit_tokens INTEGER;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_remaining_tokens INTEGER;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_reset_requests TEXT;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_reset_tokens TEXT;
ALTER TABLE xau_groq_usage_daily ADD COLUMN provider_rate_limit_observed_at TEXT;
ALTER TABLE xau_groq_usage_minute ADD COLUMN reserved_tokens INTEGER NOT NULL DEFAULT 0;
