CREATE TABLE connector_cursors (
  source TEXT PRIMARY KEY NOT NULL,
  cursor TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
