CREATE TABLE workflow_tests (
  mode TEXT NOT NULL, workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, test_id TEXT NOT NULL,
  report TEXT NOT NULL CHECK (json_valid(report)), PRIMARY KEY (mode, workflow_id, revision),
  UNIQUE(mode,test_id)
) STRICT;
