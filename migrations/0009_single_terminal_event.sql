-- A task may have only one terminal event, regardless of the outcome name.
-- If legacy rows contain conflicting terminal events, this migration intentionally
-- fails instead of deleting or rewriting audit history.
DROP INDEX IF EXISTS idx_task_events_terminal_once;

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_events_one_terminal
  ON task_events(task_id)
  WHERE event_type IN ('succeeded', 'failed', 'cancelled');
