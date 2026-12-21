-- Comments for the company Jira (S6-17.4b): the proposed text, the decision and what Jira answered.
CREATE TABLE issue_comments (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  mode TEXT NOT NULL,
  owner TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('process', 'user')),
  issue TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'approved', 'rejected', 'failed')),
  reason TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  comment_id TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX issue_comments_step ON issue_comments (run_id) WHERE origin = 'process';
--> statement-breakpoint
CREATE INDEX issue_comments_owner ON issue_comments (mode, owner, status);
