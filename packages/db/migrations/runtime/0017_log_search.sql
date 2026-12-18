DROP TABLE log_index;
--> statement-breakpoint
CREATE VIRTUAL TABLE log_index USING fts5(source UNINDEXED, offset_bytes UNINDEXED, digest UNINDEXED, msg, tokenize='trigram');
--> statement-breakpoint
CREATE TABLE log_sources (
  source TEXT PRIMARY KEY NOT NULL,
  stamp TEXT NOT NULL,
  last_row INTEGER
) STRICT;
