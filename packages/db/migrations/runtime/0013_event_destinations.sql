ALTER TABLE events ADD COLUMN mode TEXT;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN origin_id TEXT REFERENCES events(id);
--> statement-breakpoint
ALTER TABLE events ADD COLUMN occurred_at INTEGER;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN fingerprint TEXT;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN external_id TEXT;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN event_type TEXT;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN observed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX observations_pending ON events(mode,observed) WHERE mode IS NOT NULL AND origin_id IS NULL;
--> statement-breakpoint
CREATE TABLE event_destinations (
  event_id TEXT NOT NULL REFERENCES events(id), workflow_id TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
  dedup_key TEXT NOT NULL, occurred_at INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE, card_id TEXT NOT NULL UNIQUE,
  rights TEXT NOT NULL, action TEXT NOT NULL CHECK(json_valid(action)), PRIMARY KEY(event_id,workflow_id)
) STRICT;
--> statement-breakpoint
CREATE INDEX destinations_window ON event_destinations(dedup_key,workflow_id,occurred_at);
--> statement-breakpoint
ALTER TABLE connector_cursors ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
