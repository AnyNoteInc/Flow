CREATE TABLE team_meta (
  name TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE team_enrollments (
  code_hash TEXT PRIMARY KEY NOT NULL CHECK (length(code_hash) = 64),
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;
--> statement-breakpoint
CREATE TABLE team_devices (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
--> statement-breakpoint
CREATE TABLE team_publications (
  workflow_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  card_id TEXT NOT NULL,
  card_digest TEXT NOT NULL CHECK (length(card_digest) = 64),
  action TEXT NOT NULL CHECK (action IN ('publish', 'unpublish')),
  graph TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('applying', 'applied', 'failed')),
  engine_id TEXT,
  -- The last copy that reached n8n. A failed attempt leaves it unchanged, so a retry
  -- still names the right previous version.
  applied_revision INTEGER,
  applied_digest TEXT,
  -- The user who first published the workflow; only this user may change it (S5-08 adds sharing).
  owner_user_id TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES team_devices (id),
  updated_at INTEGER NOT NULL
) STRICT;
