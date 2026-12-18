ALTER TABLE config_index ADD COLUMN inventory TEXT CHECK(inventory IS NULL OR json_valid(inventory));
--> statement-breakpoint
ALTER TABLE config_index ADD COLUMN origin TEXT;
--> statement-breakpoint
ALTER TABLE trust ADD COLUMN inventory_digest TEXT;
--> statement-breakpoint
ALTER TABLE trust ADD COLUMN source_revision INTEGER CHECK(source_revision IS NULL OR source_revision>0);
--> statement-breakpoint
CREATE INDEX source_revision_by_origin ON config_index(origin,status);
