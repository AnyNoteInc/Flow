CREATE TABLE memory_changes (
  owner TEXT NOT NULL CHECK(length(owner)=64), mode TEXT NOT NULL,
  id TEXT NOT NULL, scope TEXT NOT NULL CHECK(json_valid(scope)),
  action TEXT NOT NULL CHECK(action IN ('update','forget')),
  previous TEXT NOT NULL CHECK(length(previous)=64),
  expected TEXT NOT NULL CHECK(length(expected)=64),
  PRIMARY KEY(owner,mode,id)
) STRICT;
