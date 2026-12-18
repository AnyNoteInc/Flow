ALTER TABLE runs ADD COLUMN history_pruned_at INTEGER;
--> statement-breakpoint
CREATE INDEX runs_expiry ON runs(mode,finished_at) WHERE history_pruned_at IS NULL;
