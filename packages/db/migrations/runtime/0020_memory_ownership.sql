-- The placeholder tables had no owner. Never attribute their rows to a
-- subsequent login. The old derived search index is rebuilt from Markdown.
ALTER TABLE memory_candidates RENAME TO unassigned_memory_candidates;
--> statement-breakpoint
ALTER TABLE memory_usage RENAME TO unassigned_memory_usage;
--> statement-breakpoint
DROP TABLE memory_index;
--> statement-breakpoint
CREATE TABLE memory_entries (
  row_id INTEGER PRIMARY KEY, owner TEXT NOT NULL CHECK(length(owner)=64),
  mode TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL,
  revision TEXT NOT NULL CHECK(length(revision)=64),
  entry TEXT NOT NULL CHECK(json_valid(entry)), UNIQUE(owner,mode,id)
) STRICT;
--> statement-breakpoint
CREATE INDEX memory_scope ON memory_entries(owner,mode,scope);
--> statement-breakpoint
CREATE VIRTUAL TABLE memory_index USING fts5(content,tokenize='unicode61');
--> statement-breakpoint
CREATE TABLE memory_usage (
  owner TEXT NOT NULL CHECK(length(owner)=64), mode TEXT NOT NULL,
  id TEXT NOT NULL, revision TEXT NOT NULL CHECK(length(revision)=64),
  thread_id TEXT NOT NULL, run_id TEXT NOT NULL, ts INTEGER NOT NULL,
  PRIMARY KEY(owner,mode,id,thread_id,revision)
) STRICT;
--> statement-breakpoint
CREATE INDEX memory_run ON memory_usage(owner,mode,run_id);
--> statement-breakpoint
CREATE TABLE memory_candidates (
  owner TEXT NOT NULL CHECK(length(owner)=64), mode TEXT NOT NULL, id TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
  status TEXT NOT NULL CHECK(status IN ('pending','applying','accepted','rejected','superseded')),
  card TEXT CHECK(card IS NULL OR json_valid(card)), ts INTEGER NOT NULL,
  PRIMARY KEY(owner,mode,id), UNIQUE(owner,mode,fingerprint)
) STRICT;
--> statement-breakpoint
CREATE INDEX memory_pending ON memory_candidates(owner,mode,status,ts);
