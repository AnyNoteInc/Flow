ALTER TABLE memory_entries ADD COLUMN stamp TEXT CHECK(length(stamp)=64);
--> statement-breakpoint
ALTER TABLE memory_usage ADD COLUMN stamp TEXT CHECK(length(stamp)=64);
