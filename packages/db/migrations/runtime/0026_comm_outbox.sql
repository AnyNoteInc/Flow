CREATE TABLE comm_outbox (
  operation TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id),
  approval_id TEXT UNIQUE NOT NULL REFERENCES approvals(id),
  state TEXT NOT NULL CHECK(state IN ('pending','sending','unknown','confirmed','failed','void')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
  CHECK ((state='confirmed')=(receipt IS NOT NULL))
) STRICT;
--> statement-breakpoint
CREATE INDEX comm_delivery_queue ON comm_outbox(state,created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX comm_one_dispatch ON comm_outbox(thread_id) WHERE state IN ('pending','sending','unknown');
