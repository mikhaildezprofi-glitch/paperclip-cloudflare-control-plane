ALTER TABLE agents ADD COLUMN token_hash TEXT;
ALTER TABLE agents ADD COLUMN last_seen_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_token_hash ON agents(token_hash);
