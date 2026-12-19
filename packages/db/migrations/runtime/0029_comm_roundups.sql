CREATE TABLE comm_roundups (
  owner TEXT NOT NULL, mode TEXT NOT NULL, at INTEGER NOT NULL, refs TEXT NOT NULL CHECK(json_valid(refs)),
  PRIMARY KEY(owner,mode)
) STRICT;
--> statement-breakpoint
CREATE INDEX comm_due ON threads(owner,mode,json_extract(comm_state,'$.until')) WHERE comm_state IS NOT NULL;
