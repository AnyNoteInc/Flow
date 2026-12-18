CREATE TABLE project_roots (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  workspace TEXT NOT NULL,
  source TEXT NOT NULL,
  identity TEXT NOT NULL CHECK(length(identity)=64),
  metadata TEXT NOT NULL CHECK(length(metadata)=64),
  commit_id TEXT NOT NULL CHECK(length(commit_id)=40),
  pending TEXT,
  PRIMARY KEY(repo_id,workspace,source)
) STRICT;
