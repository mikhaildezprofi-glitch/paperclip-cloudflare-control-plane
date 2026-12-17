CREATE TABLE IF NOT EXISTS xau_ai_usage_daily (
  day_utc TEXT PRIMARY KEY,
  reserved_neurons INTEGER NOT NULL DEFAULT 0 CHECK (reserved_neurons >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
