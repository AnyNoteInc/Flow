ALTER TABLE repos ADD COLUMN details TEXT CHECK (details IS NULL OR (json_valid(details) AND json_type(details)='object'));
--> statement-breakpoint
ALTER TABLE repos ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision>=0);
--> statement-breakpoint
CREATE TRIGGER bump_repo_profile AFTER UPDATE OF details,revision ON repos
WHEN OLD.remote=NEW.remote AND OLD.perimeter=NEW.perimeter AND OLD.default_branch=NEW.default_branch AND OLD.enabled=NEW.enabled
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;

--> statement-breakpoint
CREATE TRIGGER bump_repo_location_insert AFTER INSERT ON settings
WHEN NEW.name='data' AND coalesce(json_extract(NEW.value,'$.workspace'),'workspace')<>'workspace'
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_repo_location_update AFTER UPDATE OF value ON settings
WHEN NEW.name='data' AND coalesce(json_extract(OLD.value,'$.workspace'),'workspace')<>coalesce(json_extract(NEW.value,'$.workspace'),'workspace')
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER bump_repo_location_delete AFTER DELETE ON settings
WHEN OLD.name='data' AND coalesce(json_extract(OLD.value,'$.workspace'),'workspace')<>'workspace'
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
