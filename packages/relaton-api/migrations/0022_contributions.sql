-- 0022: the Contribution API (relaton-api-js#181, D5 approved).
--
-- A contribution is a proposed metadata correction or relation addition to
-- one stored document, reviewed through a moderation state machine
-- (submitted -> reviewing -> approved | rejected). Nothing here mutates the
-- corpus: an approved contribution lands as a pull request against the
-- target relaton-data-* repository — git is the review workflow and the
-- source of truth.
CREATE TABLE IF NOT EXISTS contributions (
  id TEXT PRIMARY KEY,
  flavor TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('correction', 'relation')),
  payload TEXT NOT NULL,           -- JSON: the proposed change
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted', 'reviewing', 'approved', 'rejected')),
  submitter TEXT NOT NULL,         -- GitHub login
  submitter_id INTEGER,
  submitter_name TEXT,
  submitter_email TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewer TEXT,
  review_note TEXT,
  branch TEXT,
  pr_url TEXT,
  pr_number INTEGER
);
CREATE INDEX IF NOT EXISTS idx_contributions_status ON contributions (status, created_at);

-- The moderation log: every state transition, who made it and why.
CREATE TABLE IF NOT EXISTS contribution_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  contribution_id TEXT NOT NULL REFERENCES contributions(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contribution_events_contribution ON contribution_events (contribution_id, seq);
