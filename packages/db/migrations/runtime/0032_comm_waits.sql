ALTER TABLE comm_steps ADD COLUMN operation TEXT REFERENCES comm_outbox(operation);
--> statement-breakpoint
ALTER TABLE comm_steps ADD COLUMN reply_cursor INTEGER CHECK(reply_cursor>=0);
--> statement-breakpoint
ALTER TABLE comm_steps ADD COLUMN watch_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX comm_receipt_step ON comm_steps(operation);
--> statement-breakpoint
CREATE UNIQUE INDEX comm_reply_watch ON comm_steps(watch_id);
