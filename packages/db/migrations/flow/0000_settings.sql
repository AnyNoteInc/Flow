CREATE TABLE settings (
  name TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL CHECK (json_valid(value) AND json_type(value) = 'object'),
  updated_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE ui (
  name TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL CHECK (json_valid(value))
) STRICT;
