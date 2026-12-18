CREATE TABLE workflow_deployments (
  item_id TEXT PRIMARY KEY NOT NULL REFERENCES inbox_items(id),
  stage TEXT NOT NULL CHECK(stage IN ('approved','written','imported','activating','confirmed','applied','blocked')),
  engine_id TEXT, updated_at INTEGER NOT NULL
) STRICT;
