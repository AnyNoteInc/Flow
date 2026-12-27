ALTER TABLE watch_state ADD COLUMN next_at INTEGER;
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN holds INTEGER CHECK(holds IS NULL OR holds IN (0,1));
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN checks INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN checks_day TEXT;
--> statement-breakpoint
CREATE TABLE watch_readings (
  id TEXT PRIMARY KEY NOT NULL, watch_id TEXT NOT NULL, revision INTEGER NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, title TEXT NOT NULL, facts TEXT NOT NULL CHECK(json_valid(facts)), text TEXT,
  outcome TEXT NOT NULL CHECK(outcome IN ('base','changed','match','ask','no')), UNIQUE(watch_id,seq)
) STRICT;
--> statement-breakpoint
CREATE INDEX watch_due ON watch_state(next_at) WHERE next_at IS NOT NULL;
--> statement-breakpoint
CREATE TABLE watch_picks (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('file','folder')), at INTEGER NOT NULL
) STRICT;
