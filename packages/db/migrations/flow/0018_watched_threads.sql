CREATE TABLE watched_threads (
  owner TEXT NOT NULL, mode TEXT NOT NULL, identity TEXT NOT NULL, thread_id TEXT NOT NULL, last_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner,mode,identity), UNIQUE(thread_id)
) STRICT;
--> statement-breakpoint
CREATE TABLE watch_message_refs (
  watch_id TEXT PRIMARY KEY NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  message_key TEXT NOT NULL, fingerprint TEXT NOT NULL
) STRICT;
