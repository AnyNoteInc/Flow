CREATE TABLE relay_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('sentry', 'jira', 'gitlab')),
  dedupe TEXT NOT NULL UNIQUE,
  received_at INTEGER NOT NULL,
  event TEXT NOT NULL
) STRICT;
--> statement-breakpoint
CREATE INDEX relay_events_received ON relay_events (received_at);
--> statement-breakpoint
CREATE TABLE relay_consumers (
  consumer TEXT PRIMARY KEY NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0 CHECK (acked >= 0),
  updated_at INTEGER NOT NULL
) STRICT;
