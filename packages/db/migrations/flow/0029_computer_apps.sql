-- S8-08: programs the agent has asked about, and what the person decided about each for good.
CREATE TABLE computer_apps (
  app TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  policy TEXT NOT NULL CHECK (policy IN ('ask', 'look', 'deny')),
  updated_at INTEGER NOT NULL
) STRICT;
