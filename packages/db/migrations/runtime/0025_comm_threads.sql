ALTER TABLE threads ADD COLUMN comm_key TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN connection TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN comm_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN comm_state TEXT CHECK(comm_state IS NULL OR json_valid(comm_state));
--> statement-breakpoint
CREATE UNIQUE INDEX comm_thread_key ON threads(owner,mode,comm_key) WHERE comm_key IS NOT NULL;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN comm_key TEXT;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN comm_revision INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX comm_message_key ON messages(comm_key) WHERE comm_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX comm_recent ON messages(thread_id,ts DESC,id DESC);
--> statement-breakpoint
CREATE TABLE comm_incoming (
  id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id),
  message_id TEXT NOT NULL REFERENCES messages(id), revision INTEGER NOT NULL, at INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0 CHECK(processed IN (0,1)), UNIQUE(message_id,revision)
) STRICT;
--> statement-breakpoint
CREATE INDEX comm_pending ON comm_incoming(processed,thread_id);
--> statement-breakpoint
ALTER TABLE connector_cursors ADD COLUMN comm_last TEXT;
