-- Communication access has a per-owner, per-connection revision. Including
-- unrelated subscriptions in the global grant stops independent workflows.
DROP TRIGGER bump_connectors_insert;
--> statement-breakpoint
CREATE TRIGGER bump_connectors_insert AFTER INSERT ON connectors WHEN NEW.comm_owner IS NULL
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
--> statement-breakpoint
DROP TRIGGER bump_source_status;
--> statement-breakpoint
CREATE TRIGGER bump_source_status AFTER UPDATE OF enabled,minutes ON connectors
WHEN OLD.comm_owner IS NULL OR NEW.comm_owner IS NULL
BEGIN UPDATE access_revision SET epoch=epoch+1 WHERE id=1; END;
