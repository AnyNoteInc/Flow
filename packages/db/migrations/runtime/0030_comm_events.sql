ALTER TABLE comm_incoming ADD COLUMN access_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE comm_incoming SET processed=1;
--> statement-breakpoint
CREATE INDEX comm_events_by_thread ON comm_incoming(thread_id,at);
