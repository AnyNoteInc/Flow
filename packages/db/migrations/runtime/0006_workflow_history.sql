ALTER TABLE workflow_changes ADD COLUMN mode TEXT;
--> statement-breakpoint
ALTER TABLE workflow_changes ADD COLUMN revision INTEGER;
--> statement-breakpoint
ALTER TABLE workflow_changes ADD COLUMN digest TEXT;
--> statement-breakpoint
ALTER TABLE workflow_changes ADD COLUMN author TEXT CHECK(author IS NULL OR json_valid(author));
--> statement-breakpoint
ALTER TABLE workflow_changes ADD COLUMN summary TEXT;
--> statement-breakpoint
ALTER TABLE workflow_changes ADD COLUMN document TEXT CHECK(document IS NULL OR json_valid(document));
--> statement-breakpoint
CREATE UNIQUE INDEX graph_version ON workflow_changes(mode,workflow_id,revision);
