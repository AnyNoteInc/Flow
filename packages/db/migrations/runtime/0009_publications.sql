ALTER TABLE inbox_items ADD COLUMN mode TEXT;
--> statement-breakpoint
ALTER TABLE inbox_items ADD COLUMN workflow_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX publication_pending ON inbox_items(mode,workflow_id)
  WHERE workflow_id IS NOT NULL AND run_id IS NULL AND status='pending';
--> statement-breakpoint
CREATE INDEX publication_inbox ON inbox_items(mode,status,created_at) WHERE workflow_id IS NOT NULL;
