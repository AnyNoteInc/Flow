-- The registry belongs to this profile, not the disposable runtime.
-- A file placed manually in backups/ is never a restore or rotation target.
CREATE TABLE backup_receipts (
  path TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64),
  bytes INTEGER NOT NULL CHECK(bytes>0), created_at INTEGER NOT NULL,
  mode TEXT NOT NULL
) STRICT;
