CREATE TABLE repos (id TEXT PRIMARY KEY NOT NULL, remote TEXT NOT NULL, default_branch TEXT NOT NULL, perimeter INTEGER NOT NULL DEFAULT 1) STRICT;
--> statement-breakpoint
CREATE TABLE connectors (id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, secret_ref TEXT) STRICT;
--> statement-breakpoint
CREATE TABLE permissions (scope TEXT NOT NULL, target TEXT NOT NULL, policy TEXT NOT NULL CHECK (policy IN ('allow', 'ask', 'deny')), PRIMARY KEY (scope, target)) STRICT;
--> statement-breakpoint
CREATE TABLE rules (id TEXT PRIMARY KEY NOT NULL, enabled INTEGER NOT NULL DEFAULT 0) STRICT;
--> statement-breakpoint
CREATE TABLE schedules (id TEXT PRIMARY KEY NOT NULL, workflow_id TEXT NOT NULL, cron TEXT NOT NULL, time_zone TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0) STRICT;
--> statement-breakpoint
CREATE TABLE trust (path TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL, approved_at INTEGER NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE config_index (path TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL) STRICT;
--> statement-breakpoint
CREATE TABLE watches (id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
