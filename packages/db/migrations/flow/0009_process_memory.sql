-- Physical Markdown in this profile belongs to one confirmed owner, even
-- after a reset of runtime.db. No implicit transfer on account changes.
CREATE TABLE memory_library (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner TEXT NOT NULL CHECK(length(owner)=64),
  mode TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE memory_settings (
  owner TEXT NOT NULL CHECK(length(owner)=64), mode TEXT NOT NULL,
  value TEXT NOT NULL CHECK(json_valid(value) AND json_type(value)='object'),
  updated_at INTEGER NOT NULL, PRIMARY KEY(owner,mode)
) STRICT;
