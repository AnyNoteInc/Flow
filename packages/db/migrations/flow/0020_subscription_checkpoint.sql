-- The communication cursor and messages live only in runtime.db.
-- Retain a one-way proof of the last accepted page for a history-only rebuild.
ALTER TABLE connectors ADD COLUMN comm_seen TEXT CHECK(comm_seen IS NULL OR length(comm_seen)=64);
