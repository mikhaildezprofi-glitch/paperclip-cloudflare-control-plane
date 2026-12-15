CREATE UNIQUE INDEX IF NOT EXISTS idx_task_events_terminal_once
  ON task_events(task_id, event_type)
  WHERE event_type IN ('succeeded', 'failed', 'cancelled');
