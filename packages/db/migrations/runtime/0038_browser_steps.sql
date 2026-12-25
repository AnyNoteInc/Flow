CREATE TABLE browser_steps (
  step_id TEXT PRIMARY KEY NOT NULL REFERENCES steps(id), run_id TEXT NOT NULL REFERENCES runs(id),
  node_id TEXT NOT NULL, execution_id TEXT NOT NULL, workflow TEXT NOT NULL, graph_digest TEXT NOT NULL,
  resume_cipher BLOB NOT NULL, phase TEXT NOT NULL, attempts INTEGER NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, UNIQUE(run_id,node_id)
) STRICT;
