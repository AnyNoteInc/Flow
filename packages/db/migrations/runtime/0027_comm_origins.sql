ALTER TABLE delivery_steps ADD COLUMN comm_owner TEXT CHECK(comm_owner IS NULL OR (step='draft' AND length(comm_owner)=64));
--> statement-breakpoint
CREATE TABLE comm_origins (
  thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id),
  run_id TEXT NOT NULL REFERENCES runs(id), step TEXT NOT NULL,
  UNIQUE(run_id,step)
) STRICT;
--> statement-breakpoint
ALTER TABLE inbox_items ADD COLUMN review_owner TEXT CHECK(review_owner IS NULL OR length(review_owner)=64);
