CREATE TABLE comm_attempts (
  operation TEXT PRIMARY KEY NOT NULL REFERENCES comm_outbox(operation),
  account TEXT NOT NULL, chat TEXT NOT NULL, ts INTEGER NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0
) STRICT;
--> statement-breakpoint
CREATE INDEX comm_limit_account ON comm_attempts(account,ts);
--> statement-breakpoint
CREATE INDEX comm_limit_chat ON comm_attempts(account,chat,ts);
