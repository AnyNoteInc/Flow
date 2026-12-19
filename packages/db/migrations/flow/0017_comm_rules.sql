CREATE TABLE comm_rules (
  owner TEXT NOT NULL, mode TEXT NOT NULL, settings TEXT NOT NULL CHECK(json_valid(settings)), next_at INTEGER,
  PRIMARY KEY(owner,mode)
) STRICT;
