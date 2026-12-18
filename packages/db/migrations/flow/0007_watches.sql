ALTER TABLE watches ADD COLUMN owner TEXT;
--> statement-breakpoint
ALTER TABLE watches ADD COLUMN mode TEXT;
--> statement-breakpoint
ALTER TABLE watches ADD COLUMN definition TEXT CHECK(definition IS NULL OR json_valid(definition));
--> statement-breakpoint
CREATE INDEX watches_by_owner ON watches(mode,owner,expires_at);
--> statement-breakpoint
CREATE INDEX watches_by_object ON watches(mode,source,target);
