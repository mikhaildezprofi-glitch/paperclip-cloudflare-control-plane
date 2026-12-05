-- Add bounded retry scheduling for coordinator summary runs.
ALTER TABLE coordinator_runs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE coordinator_runs ADD COLUMN next_attempt_at TEXT;

CREATE INDEX IF NOT EXISTS idx_coordinator_runs_next_attempt
  ON coordinator_runs(status, next_attempt_at);
