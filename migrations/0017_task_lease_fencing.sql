ALTER TABLE tasks ADD COLUMN lease_token TEXT;
ALTER TABLE tasks ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_lease_token
  ON tasks(lease_token)
  WHERE lease_token IS NOT NULL;

-- Test fixtures and controlled admin inserts that start a task as running must also
-- receive a lease token. Normal scheduler/assign routes set their own stronger token.
CREATE TRIGGER IF NOT EXISTS trg_tasks_lease_token_on_running_insert
AFTER INSERT ON tasks
WHEN NEW.status = 'running' AND NEW.lease_token IS NULL
BEGIN
  UPDATE tasks
  SET lease_token = lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-a' || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
      lease_generation = CASE WHEN NEW.lease_generation < 1 THEN 1 ELSE NEW.lease_generation END
  WHERE id = NEW.id;
END;
