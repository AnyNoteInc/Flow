ALTER TABLE activity_daily RENAME TO activity_legacy;
--> statement-breakpoint
CREATE TABLE activity_daily (
  mode TEXT NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL, actor TEXT NOT NULL,
  workflow TEXT NOT NULL, repo TEXT NOT NULL, agent TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
  count INTEGER NOT NULL, elapsed INTEGER NOT NULL, recovered INTEGER NOT NULL,
  PRIMARY KEY(mode,day,hour,actor,workflow,repo,agent,channel,kind)
) STRICT;
--> statement-breakpoint
CREATE TABLE activity_events (
  mode TEXT NOT NULL, event_key TEXT NOT NULL, ts INTEGER NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL,
  actor TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body)), historical INTEGER NOT NULL CHECK(historical IN (0,1)),
  session TEXT, seq INTEGER, PRIMARY KEY(mode,event_key)
) STRICT;
--> statement-breakpoint
CREATE INDEX activity_lookup ON activity_events(mode,day,ts DESC,event_key DESC);
--> statement-breakpoint
CREATE INDEX activity_journal ON activity_events(mode,session);
--> statement-breakpoint
CREATE TABLE activity_progress (
  mode TEXT PRIMARY KEY NOT NULL, zone TEXT NOT NULL, approvals INTEGER NOT NULL, audit INTEGER NOT NULL,
  recovered INTEGER NOT NULL DEFAULT 0 CHECK(recovered IN (0,1))
) STRICT;
--> statement-breakpoint
CREATE TABLE activity_dirty (run_id TEXT PRIMARY KEY NOT NULL) STRICT;
--> statement-breakpoint
INSERT INTO activity_dirty SELECT id FROM runs WHERE mode IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER activity_start AFTER INSERT ON runs
BEGIN INSERT OR IGNORE INTO activity_dirty VALUES(NEW.id); END;
--> statement-breakpoint
CREATE TRIGGER activity_run AFTER UPDATE OF status ON runs
BEGIN INSERT OR IGNORE INTO activity_dirty VALUES(NEW.id); END;
--> statement-breakpoint
CREATE TRIGGER activity_step AFTER UPDATE OF status ON steps WHEN NEW.finished_at IS NOT NULL
BEGIN INSERT OR IGNORE INTO activity_dirty VALUES(NEW.run_id); END;
--> statement-breakpoint
CREATE TABLE activity_audits (id INTEGER PRIMARY KEY, mode TEXT NOT NULL) STRICT;
--> statement-breakpoint
CREATE INDEX activity_audit_mode ON activity_audits(mode,id);
--> statement-breakpoint
CREATE TABLE activity_source (singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL) STRICT;
--> statement-breakpoint
CREATE TRIGGER activity_audit AFTER INSERT ON audit_log
BEGIN INSERT INTO activity_audits(id,mode) SELECT NEW.id,mode FROM activity_source; END;
