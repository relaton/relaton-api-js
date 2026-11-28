-- relaton-api-js#190: the bulk-dump exports (relaton-dumps#1) walk
-- documents_v2 per flavor; without this index every generation probe and
-- page read full-scans the table (D1's 10-second burst throttle rejects
-- the walk on the big flavors). Index supports both the COUNT/MAX probe
-- and the key-ordered cursor walk.
CREATE INDEX IF NOT EXISTS idx_dv2_flavor_key ON documents_v2 (flavor, key);
