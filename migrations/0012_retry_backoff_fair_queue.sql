ALTER TABLE tasks ADD COLUMN next_attempt_at TEXT;
ALTER TABLE organizations ADD COLUMN last_dispatched_at TEXT;

CREATE INDEX IF NOT EXISTS idx_tasks_queue_ready
  ON tasks(status, next_attempt_at, priority, created_at);

CREATE INDEX IF NOT EXISTS idx_organizations_dispatch_fairness
  ON organizations(last_dispatched_at);
