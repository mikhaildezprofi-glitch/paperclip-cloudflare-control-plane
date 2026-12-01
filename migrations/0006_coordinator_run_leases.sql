ALTER TABLE coordinator_runs ADD COLUMN lease_owner TEXT;
ALTER TABLE coordinator_runs ADD COLUMN lease_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_coordinator_runs_lease
  ON coordinator_runs(status, lease_expires_at);
