-- S8-11: what the person approved, by the settings the process itself uses. Empty when an approval did not outlive
-- the change of the rule; `inbox_items.content` keeps the hash of the old rule and is never rewritten.
ALTER TABLE workflow_deployments ADD COLUMN rights TEXT;
--> statement-breakpoint
-- When the run of automatic saves behind this draft began. NULL for a version somebody saved on purpose.
ALTER TABLE workflow_changes ADD COLUMN saving_since INTEGER;
