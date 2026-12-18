CREATE TABLE delivery_steps (
  run_id TEXT NOT NULL REFERENCES runs(id),
  step TEXT NOT NULL CHECK (step IN ('push','mr','draft')),
  item_id TEXT NOT NULL REFERENCES inbox_items(id),
  approval_digest TEXT NOT NULL CHECK (length(approval_digest)=64),
  result TEXT NOT NULL CHECK (json_valid(result) AND json_extract(result,'$.stage')=step),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id,step)
) STRICT;
--> statement-breakpoint
CREATE TRIGGER delivery_immutable_update BEFORE UPDATE ON delivery_steps
BEGIN SELECT RAISE(ABORT, 'delivery entries are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER delivery_immutable_delete BEFORE DELETE ON delivery_steps
BEGIN SELECT RAISE(ABORT, 'delivery entries are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER delivery_immutable_replace BEFORE INSERT ON delivery_steps
WHEN EXISTS (SELECT 1 FROM delivery_steps WHERE run_id=NEW.run_id AND step=NEW.step)
BEGIN SELECT RAISE(ABORT, 'delivery entries are append-only'); END;
