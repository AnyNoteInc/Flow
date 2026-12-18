ALTER TABLE config_index ADD COLUMN revision INTEGER CHECK(revision IS NULL OR revision > 0);
