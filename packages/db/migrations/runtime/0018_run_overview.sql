ALTER TABLE runs ADD COLUMN control_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE queue_controls (
  mode TEXT PRIMARY KEY NOT NULL,
  paused INTEGER NOT NULL CHECK (paused IN (0,1)),
  revision INTEGER NOT NULL CHECK (revision > 0)
) STRICT;
--> statement-breakpoint
CREATE TABLE run_periods (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  phase TEXT NOT NULL CHECK (phase IN ('queued','running','waiting','reply')),
  since INTEGER NOT NULL,
  until INTEGER CHECK (until IS NULL OR until>=since)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX run_period_open ON run_periods(run_id) WHERE until IS NULL;
--> statement-breakpoint
CREATE INDEX run_period_timeline ON run_periods(run_id, since);
--> statement-breakpoint
INSERT INTO run_periods(run_id,phase,since)
SELECT r.id, CASE WHEN r.status='waiting' AND EXISTS(
  SELECT 1 FROM steps s WHERE s.run_id=r.id AND s.kind='wait' AND s.status='waiting'
) THEN 'reply' ELSE r.status END, CAST(unixepoch('subsec')*1000 AS INTEGER)
FROM runs r WHERE r.status IN ('queued','running','waiting');
