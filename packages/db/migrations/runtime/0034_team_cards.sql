-- Cards from a team server (S5-08). The server keeps the cards and the decisions; the desktop
-- keeps the last copy it received and a cursor, both written in one transaction per page.
CREATE TABLE team_cards (
  server TEXT NOT NULL,
  id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  item TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (server, id)
);
--> statement-breakpoint
CREATE INDEX team_cards_status ON team_cards (status, sequence);
--> statement-breakpoint
CREATE TABLE team_card_cursors (
  server TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
