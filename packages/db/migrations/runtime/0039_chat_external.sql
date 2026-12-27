-- S8-07: the session holds pages, letters or answers of servers, so Codex never remembers it.
ALTER TABLE threads ADD COLUMN external INTEGER NOT NULL DEFAULT 0 CHECK (external IN (0, 1));
--> statement-breakpoint
-- Earlier builds only switched the memory of such a session off.
UPDATE threads SET external = 1 WHERE source = 'chat' AND (json_extract(route, '$.kind') = 'mcp'
  OR json_extract(route, '$.kind') = 'personal' AND memory = 0);
