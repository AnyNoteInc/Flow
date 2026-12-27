-- S8-11: what a block gave in full; `steps.summary` keeps the first 500 characters. `owner` is set for text that comes
-- from the person's mailbox: only that account reads it. Goes with the history of the run.
CREATE TABLE step_outputs (
  step_id TEXT PRIMARY KEY NOT NULL REFERENCES steps(id) ON DELETE CASCADE, output TEXT NOT NULL, owner TEXT
) STRICT;
