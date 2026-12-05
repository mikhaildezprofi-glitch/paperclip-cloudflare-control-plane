ALTER TABLE organizations ADD COLUMN paused_at TEXT;
ALTER TABLE organizations ADD COLUMN pause_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_organizations_paused
  ON organizations(paused_at);
