ALTER TABLE agents ADD COLUMN claim_token TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_claim_token
  ON agents(claim_token)
  WHERE claim_token IS NOT NULL;
