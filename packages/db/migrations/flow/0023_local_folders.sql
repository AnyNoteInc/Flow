-- S7-10: the person's own folders of repositories, picked in the system window. The path is the folder's real path at
-- the time it was picked, the identity its device and inode: a folder that a link or another folder replaced is not walked.
CREATE TABLE local_folders (
  id TEXT PRIMARY KEY NOT NULL,
  path TEXT NOT NULL UNIQUE,
  identity TEXT NOT NULL,
  added_at INTEGER NOT NULL
) STRICT;
