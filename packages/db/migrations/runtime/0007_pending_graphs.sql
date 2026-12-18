CREATE TABLE workflow_writes (
  mode TEXT NOT NULL, workflow_id TEXT NOT NULL, revision INTEGER NOT NULL,
  digest TEXT NOT NULL, author TEXT NOT NULL CHECK(json_valid(author)),
  PRIMARY KEY(mode,workflow_id)
) STRICT;
