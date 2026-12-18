ALTER TABLE runs ADD COLUMN graph_revision INTEGER CHECK (graph_revision IS NULL OR graph_revision > 0);
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN graph_digest TEXT CHECK ((graph_digest IS NULL) = (graph_revision IS NULL) AND (graph_digest IS NULL OR length(graph_digest)=64));
--> statement-breakpoint
ALTER TABLE steps ADD COLUMN node_id TEXT;
