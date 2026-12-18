ALTER TABLE watch_state ADD COLUMN initialized INTEGER NOT NULL DEFAULT 0 CHECK(initialized IN (0,1));
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN fingerprint TEXT;
--> statement-breakpoint
ALTER TABLE watch_state ADD COLUMN error TEXT;
--> statement-breakpoint
ALTER TABLE watch_hits ADD COLUMN event_id TEXT;
--> statement-breakpoint
ALTER TABLE watch_hits ADD COLUMN receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt));
--> statement-breakpoint
CREATE UNIQUE INDEX watch_once_per_event ON watch_hits(watch_id,event_id);
--> statement-breakpoint
CREATE UNIQUE INDEX watch_once_per_expiry ON watch_hits(watch_id) WHERE event_id IS NULL;
--> statement-breakpoint
CREATE TABLE watch_checks (
  watch_id TEXT NOT NULL, revision INTEGER NOT NULL, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  PRIMARY KEY(watch_id,event_id)
) STRICT;
--> statement-breakpoint
CREATE INDEX watched_events ON events(mode,source,external_id,event_type) WHERE origin_id IS NULL;
