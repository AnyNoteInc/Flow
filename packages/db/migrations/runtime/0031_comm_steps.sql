CREATE TABLE comm_steps (
  step_id TEXT PRIMARY KEY NOT NULL REFERENCES steps(id), run_id TEXT NOT NULL REFERENCES runs(id),
  node_id TEXT NOT NULL, execution_id TEXT NOT NULL, graph_digest TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES comm_incoming(id), thread_id TEXT NOT NULL REFERENCES threads(id),
  snapshot TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(run_id,node_id)
) STRICT;
--> statement-breakpoint
CREATE INDEX comm_steps_by_thread ON comm_steps(thread_id,created_at);
