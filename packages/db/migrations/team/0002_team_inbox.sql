-- The team inbox (S5-08). A card stops one approval step of a run until its owner decides.
-- Every change of a card takes the next sequence number, so desktops follow one cursor.
-- resume_cipher is n8n's resume address, sealed with the core's state key (never in clear).
CREATE TABLE team_inbox (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES team_runs (run_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  sequence INTEGER NOT NULL UNIQUE CHECK (sequence > 0),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  version INTEGER NOT NULL CHECK (version > 0),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resume_cipher TEXT,
  resumed_at INTEGER,
  resume_attempts INTEGER NOT NULL DEFAULT 0,
  decision_read_at INTEGER,
  UNIQUE (run_id, node_id)
) STRICT;
--> statement-breakpoint
-- Who decided what, on which version and digest of the card.
CREATE TABLE team_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  card_id TEXT NOT NULL REFERENCES team_inbox (id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  version INTEGER NOT NULL,
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  UNIQUE (card_id, version)
) STRICT;
--> statement-breakpoint
-- The report of an agent step is what the next approval shows.
ALTER TABLE team_run_steps ADD COLUMN report TEXT;
