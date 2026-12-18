CREATE TABLE project_slots (
  run_id TEXT PRIMARY KEY NOT NULL,
  workspace TEXT NOT NULL,
  identity TEXT NOT NULL CHECK(length(identity)=64)
) STRICT;
