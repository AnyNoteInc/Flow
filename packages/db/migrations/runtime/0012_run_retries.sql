ALTER TABLE runs ADD COLUMN retry_of TEXT REFERENCES runs(id) CHECK (retry_of IS NULL OR retry_of<>id);
--> statement-breakpoint
CREATE INDEX runs_retries ON runs(retry_of) WHERE retry_of IS NOT NULL;
