-- S6-17.1: company connections saved in the app. The document holds no secrets: its
-- ${secret:company.<name>.<slot>} references point into the OS keychain.
CREATE TABLE company_connections (
  name TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  document TEXT NOT NULL CHECK(json_valid(document)),
  revision INTEGER NOT NULL CHECK(revision > 0),
  updated_at INTEGER NOT NULL
);
