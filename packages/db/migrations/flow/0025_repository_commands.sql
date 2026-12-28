-- S8-12: commands the person saved for a repository of theirs, run by a button in the terminal of a branch; and the remote
-- that has a branch's base, when the person's repository has no such branch of its own.
ALTER TABLE local_repositories ADD COLUMN setup_command TEXT;
--> statement-breakpoint
ALTER TABLE local_repositories ADD COLUMN build_command TEXT;
--> statement-breakpoint
ALTER TABLE local_repositories ADD COLUMN test_command TEXT;
--> statement-breakpoint
ALTER TABLE local_branches ADD COLUMN base_remote TEXT;
