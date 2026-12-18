ALTER TABLE xau_ai_usage_daily ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE xau_ai_usage_daily ADD COLUMN total_prompt_chars INTEGER NOT NULL DEFAULT 0;
ALTER TABLE xau_ai_usage_daily ADD COLUMN max_prompt_chars INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS xau_groq_usage_daily (
  day_utc TEXT PRIMARY KEY,
  reserved_requests INTEGER NOT NULL DEFAULT 0 CHECK (reserved_requests >= 0),
  reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS xau_groq_usage_minute (
  minute_utc TEXT PRIMARY KEY,
  reserved_requests INTEGER NOT NULL DEFAULT 0 CHECK (reserved_requests >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
