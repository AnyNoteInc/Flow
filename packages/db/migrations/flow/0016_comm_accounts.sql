ALTER TABLE connectors ADD COLUMN comm_owner TEXT CHECK(comm_owner IS NULL OR length(comm_owner)=64);
--> statement-breakpoint
ALTER TABLE connectors ADD COLUMN comm_mode TEXT;
--> statement-breakpoint
ALTER TABLE connectors ADD COLUMN comm_settings TEXT CHECK(comm_settings IS NULL OR json_valid(comm_settings));
--> statement-breakpoint
CREATE INDEX subscriptions_owner ON connectors(comm_owner,comm_mode,kind) WHERE comm_owner IS NOT NULL;
