CREATE TABLE IF NOT EXISTS mcp_idempotency (
  tool_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  response_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tool_name, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_mcp_idempotency_created
  ON mcp_idempotency(created_at);
