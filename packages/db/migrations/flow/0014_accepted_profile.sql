ALTER TABLE config_index ADD COLUMN saved_hash TEXT CHECK(saved_hash IS NULL OR length(saved_hash)=64);
