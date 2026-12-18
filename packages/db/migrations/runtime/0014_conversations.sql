ALTER TABLE threads ADD COLUMN owner TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN mode TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN route TEXT CHECK(route IS NULL OR json_valid(route));
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN updated_at INTEGER;
--> statement-breakpoint
CREATE INDEX chat_history_owner ON threads(mode,owner,updated_at DESC) WHERE owner IS NOT NULL;
--> statement-breakpoint
CREATE INDEX chat_messages_thread ON messages(thread_id);
--> statement-breakpoint
CREATE TABLE chat_requests (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, mode TEXT NOT NULL, request_id TEXT NOT NULL,
  thread_id TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), UNIQUE(owner,mode,request_id)
) STRICT;
