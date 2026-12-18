CREATE TABLE chat_routes (
  owner TEXT NOT NULL, mode TEXT NOT NULL, route TEXT NOT NULL CHECK(json_valid(route)),
  PRIMARY KEY(owner,mode)
) STRICT;
