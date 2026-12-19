-- Rebuild the derived aggregates from facts on the next refresh. Each
-- connection has its own bucket so hidden owners never affect the totals.
-- Reproject old message runs (including their old compose-as-draft facts)
-- and old decisions. The source approvals and audit records are immutable.
DELETE FROM activity_events
WHERE json_extract(body,'$.channel') IN ('mattermost','mail','telegram')
  OR json_extract(body,'$.runId') IN (
    SELECT r.id FROM runs r JOIN events e ON r.event_id=e.id JOIN comm_incoming i ON i.id=e.origin_id
  )
  OR (json_extract(body,'$.channel')='inbox' AND ts IN (
    SELECT a.ts FROM approvals a JOIN threads t ON t.id=a.item_id WHERE t.comm_key IS NOT NULL
  ));
--> statement-breakpoint
DROP TABLE activity_daily;
--> statement-breakpoint
CREATE TABLE activity_daily (
  mode TEXT NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL, actor TEXT NOT NULL,
  workflow TEXT NOT NULL, repo TEXT NOT NULL, agent TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
  count INTEGER NOT NULL, elapsed INTEGER NOT NULL, recovered INTEGER NOT NULL, audience TEXT NOT NULL,
  PRIMARY KEY(mode,day,hour,actor,workflow,repo,agent,channel,kind,audience)
) STRICT;
--> statement-breakpoint
CREATE INDEX comm_audit_target ON audit_log(target,action,id);
--> statement-breakpoint
CREATE INDEX comm_approval_target ON approvals(item_id,ts);
--> statement-breakpoint
UPDATE activity_progress SET zone='' WHERE mode IS NOT NULL;
