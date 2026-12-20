-- What started a server run (S5-15): a relay event or a schedule slot, at most once per workflow.
-- A trigger whose run never got an execution may start again under the same key.
CREATE TABLE team_triggers (
  key TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX team_triggers_created ON team_triggers (created_at);
--> statement-breakpoint
-- The event a run started from, as plain text for the agent; it never holds a secret.
ALTER TABLE team_runs ADD COLUMN input TEXT;
