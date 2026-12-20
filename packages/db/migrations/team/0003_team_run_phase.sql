-- Where a server run stands (S5-10), as n8n reports it, and which agent machine ran each step.
-- status keeps its meaning for the node bridge (a failed start can never be bound); phase is what people see.
ALTER TABLE team_runs ADD COLUMN phase TEXT NOT NULL DEFAULT 'running'
  CHECK (phase IN ('running', 'waiting', 'completed', 'failed', 'interrupted', 'cancelled'));
--> statement-breakpoint
ALTER TABLE team_runs ADD COLUMN finished_at INTEGER;
--> statement-breakpoint
ALTER TABLE team_runs ADD COLUMN checked_at INTEGER;
--> statement-breakpoint
UPDATE team_runs SET phase = 'failed', finished_at = created_at WHERE status = 'failed';
--> statement-breakpoint
CREATE INDEX team_runs_phase ON team_runs (phase, checked_at);
--> statement-breakpoint
ALTER TABLE team_run_steps ADD COLUMN host TEXT;
