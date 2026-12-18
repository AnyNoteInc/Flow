ALTER TABLE inbox_items ADD COLUMN run_id TEXT REFERENCES runs(id);
--> statement-breakpoint
ALTER TABLE inbox_items ADD COLUMN created_at INTEGER;
--> statement-breakpoint
ALTER TABLE inbox_items ADD COLUMN content TEXT CHECK (content IS NULL OR json_valid(content));
--> statement-breakpoint
ALTER TABLE inbox_items ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
--> statement-breakpoint
CREATE UNIQUE INDEX inbox_one_pending ON inbox_items (run_id) WHERE status='pending';
--> statement-breakpoint
CREATE INDEX inbox_by_run ON inbox_items (run_id,created_at);
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN actor TEXT NOT NULL DEFAULT 'user';
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN snapshot TEXT CHECK (snapshot IS NULL OR json_valid(snapshot));
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN digest TEXT;
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN comment TEXT;
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN version INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX approvals_once ON approvals (item_id,version);
--> statement-breakpoint
CREATE TRIGGER approval_immutable_update BEFORE UPDATE ON approvals
BEGIN SELECT RAISE(ABORT, 'approvals are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER approval_immutable_delete BEFORE DELETE ON approvals
BEGIN SELECT RAISE(ABORT, 'approvals are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER approval_immutable_replace BEFORE INSERT ON approvals
WHEN EXISTS (SELECT 1 FROM approvals WHERE id=NEW.id OR (item_id=NEW.item_id AND version=NEW.version))
BEGIN SELECT RAISE(ABORT, 'approvals are append-only'); END;
