CREATE TABLE team_packages (
  owner TEXT NOT NULL,
  mode TEXT NOT NULL,
  name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','revoked','missing')),
  revision INTEGER NOT NULL CHECK(revision>0),
  active TEXT,
  previous TEXT,
  selected_revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(owner,mode,name)
);
