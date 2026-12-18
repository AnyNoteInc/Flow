ALTER TABLE rules ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE rules ADD COLUMN definition TEXT CHECK(definition IS NULL OR json_valid(definition));
