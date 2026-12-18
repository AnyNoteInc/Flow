DROP TRIGGER bump_schedules_insert;
--> statement-breakpoint
DROP TRIGGER bump_schedules_update;
--> statement-breakpoint
DROP TRIGGER bump_schedules_delete;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN mode TEXT;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN activation TEXT;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN graph_revision INTEGER;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN graph_digest TEXT;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN name TEXT;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN catch_up INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN control INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE schedules ADD COLUMN next_at INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX scheduled_workflows ON schedules(mode,workflow_id) WHERE activation IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER bump_schedules_insert AFTER INSERT ON schedules WHEN NEW.activation IS NULL
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_schedules_update AFTER UPDATE ON schedules WHEN NEW.activation IS NULL OR OLD.activation IS NULL
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_schedules_delete AFTER DELETE ON schedules WHEN OLD.activation IS NULL
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
