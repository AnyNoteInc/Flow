-- S7-08: service accounts the core signs in with on a site of the built-in browser.
-- The password is a ${secret:<name>} in the OS keychain; only its name is kept here.
CREATE TABLE browser_accounts (
  site TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  secret TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
