ALTER TABLE tasks ADD COLUMN delegation_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_parent_delegation_key
  ON tasks(parent_task_id, delegation_key)
  WHERE parent_task_id IS NOT NULL AND delegation_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS coordinator_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_attempt INTEGER NOT NULL CHECK (task_attempt BETWEEN 1 AND 3),
  phase TEXT NOT NULL CHECK (phase IN ('plan', 'summary')),
  request_key TEXT NOT NULL UNIQUE,
  hermes_run_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('submitting', 'running', 'completed', 'failed', 'cancelled')),
  output_text TEXT,
  result_json TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  UNIQUE(task_id, task_attempt, phase)
);

CREATE INDEX IF NOT EXISTS idx_coordinator_runs_status_updated
  ON coordinator_runs(status, updated_at);
