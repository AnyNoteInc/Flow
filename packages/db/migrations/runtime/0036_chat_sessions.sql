ALTER TABLE threads ADD COLUMN title TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN pinned_at INTEGER;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN archived_at INTEGER;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN removed_at INTEGER;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN memory INTEGER;
--> statement-breakpoint
CREATE TABLE codex_threads (
  id TEXT PRIMARY KEY NOT NULL, mode TEXT NOT NULL, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL, detached_at INTEGER, forget_at INTEGER
) STRICT;
--> statement-breakpoint
CREATE INDEX codex_threads_session ON codex_threads(thread_id, created_at);
