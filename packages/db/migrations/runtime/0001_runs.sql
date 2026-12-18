ALTER TABLE events ADD COLUMN payload TEXT CHECK (payload IS NULL OR json_valid(payload));
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN mode TEXT CHECK (mode IN ('replay','live'));
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN event_id TEXT REFERENCES events(id);
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 9);
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN dispatched_at INTEGER;
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN finished_at INTEGER;
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN execution_id TEXT;
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN engine_workflow TEXT;
--> statement-breakpoint
CREATE INDEX runs_queue ON runs (status, priority DESC, started_at);
--> statement-breakpoint
CREATE UNIQUE INDEX runs_by_event ON runs (event_id);
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN kind TEXT;
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN started_at INTEGER;
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN finished_at INTEGER;
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN thread_id TEXT;
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN model TEXT;
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN summary TEXT;
--> statement-breakpoint
CREATE INDEX steps_run ON steps (run_id);
--> statement-breakpoint
CREATE UNIQUE INDEX steps_active ON steps (run_id) WHERE status IN ('running','waiting');
