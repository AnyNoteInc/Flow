CREATE TABLE memory_cleanup (
  owner TEXT NOT NULL CHECK(length(owner)=64), mode TEXT NOT NULL,
  schedule TEXT NOT NULL, next_at INTEGER NOT NULL, last_at INTEGER,
  PRIMARY KEY(owner, mode)
) STRICT;
