-- Runs the team core dispatched into n8n (S5-07). The first execution that n8n confirms for
-- the run binds it: a later step from another execution cannot act for this run.
CREATE TABLE team_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  workflow_id TEXT NOT NULL REFERENCES team_publications (workflow_id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  engine_id TEXT NOT NULL,
  execution_id TEXT,
  status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'failed')),
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE INDEX team_runs_created ON team_runs (created_at);
--> statement-breakpoint
-- One agent thread per step of a run: a repeated call while it runs or after it finished is refused.
CREATE TABLE team_run_steps (
  run_id TEXT NOT NULL REFERENCES team_runs (run_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, node_id)
) STRICT;
