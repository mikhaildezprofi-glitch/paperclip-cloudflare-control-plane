-- Persist sanitized Hermes model/provider metadata and token usage for quota visibility.
ALTER TABLE coordinator_runs ADD COLUMN provider_name TEXT;
ALTER TABLE coordinator_runs ADD COLUMN model_name TEXT;
ALTER TABLE coordinator_runs ADD COLUMN usage_json TEXT;

CREATE INDEX idx_coordinator_runs_provider_created
  ON coordinator_runs(provider_name, created_at);

CREATE INDEX idx_coordinator_runs_created_at
  ON coordinator_runs(created_at);
