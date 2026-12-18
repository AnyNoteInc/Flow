CREATE TABLE access_revision(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL) STRICT;
--> statement-breakpoint
INSERT INTO access_revision VALUES(1,0);
--> statement-breakpoint
CREATE TRIGGER bump_permissions_insert AFTER INSERT ON permissions
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_permissions_update AFTER UPDATE OF scope,target,policy ON permissions
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_permissions_delete AFTER DELETE ON permissions
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_schedules_insert AFTER INSERT ON schedules
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_schedules_update AFTER UPDATE OF id,workflow_id,cron,time_zone,enabled ON schedules
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_schedules_delete AFTER DELETE ON schedules
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_connectors_insert AFTER INSERT ON connectors
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_connectors_update AFTER UPDATE OF id,kind,secret_ref ON connectors
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_connectors_delete AFTER DELETE ON connectors
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_repos_insert AFTER INSERT ON repos
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_repos_update AFTER UPDATE OF id,remote,default_branch,perimeter ON repos
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_repos_delete AFTER DELETE ON repos
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
