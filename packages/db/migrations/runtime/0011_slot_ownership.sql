CREATE INDEX steps_thread_owner ON steps(thread_id,run_id) WHERE thread_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX runs_queue_priority ON runs(mode,priority DESC,started_at) WHERE status='queued';
