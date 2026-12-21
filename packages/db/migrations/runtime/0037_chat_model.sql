ALTER TABLE threads ADD COLUMN model TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN effort TEXT;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN context_tokens INTEGER;
--> statement-breakpoint
ALTER TABLE threads ADD COLUMN context_window INTEGER;
