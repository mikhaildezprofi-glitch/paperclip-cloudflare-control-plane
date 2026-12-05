CREATE UNIQUE INDEX IF NOT EXISTS idx_task_events_retry_scheduled_attempt
  ON task_events(task_id, event_type, message)
  WHERE event_type = 'retry_scheduled';
