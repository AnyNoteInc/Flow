-- S7-11: repositories of the person's own folders that Flow made a clone of, and the branches it keeps there. `place` is
-- where the repository is inside its folder. `perimeter`: Codex does not see the repository's code (on by default).
CREATE TABLE local_repositories (
  id TEXT PRIMARY KEY NOT NULL,
  folder TEXT NOT NULL REFERENCES local_folders(id),
  place TEXT NOT NULL,
  perimeter INTEGER NOT NULL DEFAULT 1 CHECK (perimeter IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE (folder, place)
) STRICT;
--> statement-breakpoint
CREATE TABLE local_branches (
  id TEXT PRIMARY KEY NOT NULL,
  repository TEXT NOT NULL REFERENCES local_repositories(id),
  name TEXT NOT NULL,
  base TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  pushed_commit TEXT,
  pushed_at INTEGER,
  UNIQUE (repository, name)
) STRICT;
