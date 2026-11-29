-- relaton-dumps#1: the dump-export generation probe (COUNT + MAX(indexed_at)
-- per flavor) row-read every row of the flavor — ieee's 46 MB probe alone
-- tripped D1's 10-second burst window. With indexed_at in the index, MAX is
-- the range's rightmost entry and COUNT is an index-only scan.
CREATE INDEX IF NOT EXISTS idx_dv2_flavor_indexed ON documents_v2 (flavor, indexed_at);
