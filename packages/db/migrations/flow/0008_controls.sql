ALTER TABLE connectors ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1));
--> statement-breakpoint
ALTER TABLE connectors ADD COLUMN minutes INTEGER NOT NULL DEFAULT 1 CHECK (minutes BETWEEN 1 AND 5);
--> statement-breakpoint
ALTER TABLE repos ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1));
--> statement-breakpoint
CREATE TRIGGER bump_repo_status AFTER UPDATE OF enabled ON repos
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_source_status AFTER UPDATE OF enabled,minutes ON connectors
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
