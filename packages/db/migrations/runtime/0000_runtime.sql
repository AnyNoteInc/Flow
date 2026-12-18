CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  fields TEXT NOT NULL CHECK (json_valid(fields) AND json_type(fields) = 'array')
) STRICT;
--> statement-breakpoint
CREATE TRIGGER audit_immutable_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER audit_immutable_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER audit_immutable_replace BEFORE INSERT ON audit_log
WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
--> statement-breakpoint
CREATE TABLE runs (id TEXT PRIMARY KEY NOT NULL, workflow_id TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE steps (id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), status TEXT NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE events (id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, dedup_key TEXT NOT NULL UNIQUE) STRICT;
--> statement-breakpoint
CREATE TABLE inbox_items (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE approvals (id TEXT PRIMARY KEY NOT NULL, item_id TEXT NOT NULL REFERENCES inbox_items(id), decision TEXT NOT NULL, ts INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE threads (id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE messages (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id), role TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE activity_daily (day TEXT NOT NULL, actor TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(day, actor)) STRICT;
--> statement-breakpoint
CREATE VIRTUAL TABLE log_index USING fts5(source UNINDEXED, offset_bytes UNINDEXED, msg);
--> statement-breakpoint
CREATE VIRTUAL TABLE memory_index USING fts5(path UNINDEXED, content);
--> statement-breakpoint
CREATE TABLE memory_usage (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, path TEXT NOT NULL, ts INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE memory_candidates (id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE workflow_changes (id TEXT PRIMARY KEY NOT NULL, workflow_id TEXT NOT NULL, status TEXT NOT NULL, ts INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE watch_state (watch_id TEXT PRIMARY KEY NOT NULL, cursor TEXT, updated_at INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE watch_hits (id TEXT PRIMARY KEY NOT NULL, watch_id TEXT NOT NULL, ts INTEGER NOT NULL) STRICT;
