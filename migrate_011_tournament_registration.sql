-- migrate_011: tournament registration, draw, scheduling and results
-- (BR-18..BR-22, DATABASE.md §7.2). Additive only: two columns on
-- tournaments plus three new tables. Casual tables/counters untouched.

ALTER TABLE tournaments ADD COLUMN registration_status TEXT NOT NULL DEFAULT 'draft' CHECK (registration_status IN ('draft', 'open', 'closed'));
ALTER TABLE tournaments ADD COLUMN draw_generated_at INTEGER;

CREATE TABLE tournament_entries (
  id TEXT PRIMARY KEY NOT NULL,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id),
  category_id TEXT NOT NULL REFERENCES tournament_categories(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired', 'withdrawn')),
  seed INTEGER CHECK (seed IS NULL OR seed >= 1),
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);
CREATE UNIQUE INDEX idx_tournament_entries_seed
  ON tournament_entries(tournament_id, category_id, seed) WHERE seed IS NOT NULL;
CREATE INDEX idx_tournament_entries_list
  ON tournament_entries(tournament_id, category_id, status, created_at);

CREATE TABLE tournament_entry_members (
  entry_id TEXT NOT NULL REFERENCES tournament_entries(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  member_role TEXT NOT NULL CHECK (member_role IN ('captain', 'partner')),
  status TEXT NOT NULL CHECK (status IN ('invited', 'accepted', 'rejected')),
  invited_by_user_id INTEGER NOT NULL REFERENCES users(id),
  responded_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (entry_id, user_id)
);
CREATE INDEX idx_tournament_entry_members_user
  ON tournament_entry_members(user_id, status);

CREATE TABLE tournament_matches (
  id TEXT PRIMARY KEY NOT NULL,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id),
  category_id TEXT NOT NULL REFERENCES tournament_categories(id),
  round INTEGER NOT NULL CHECK (round >= 1),
  position INTEGER NOT NULL CHECK (position >= 1),
  entry1_id TEXT REFERENCES tournament_entries(id),
  entry2_id TEXT REFERENCES tournament_entries(id),
  next_match_id TEXT REFERENCES tournament_matches(id),
  next_slot INTEGER CHECK (next_slot IS NULL OR next_slot IN (1, 2)),
  scheduled_court_id INTEGER REFERENCES courts(id),
  scheduled_start_at INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'in_progress', 'completed')),
  score_text TEXT,
  winner_entry_id TEXT REFERENCES tournament_entries(id),
  completed_by_user_id INTEGER REFERENCES users(id),
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  UNIQUE (category_id, round, position),
  CHECK ((scheduled_court_id IS NULL AND scheduled_start_at IS NULL) OR (scheduled_court_id IS NOT NULL AND scheduled_start_at IS NOT NULL)),
  CHECK ((next_match_id IS NULL AND next_slot IS NULL) OR (next_match_id IS NOT NULL AND next_slot IS NOT NULL)),
  CHECK (winner_entry_id IS NULL OR winner_entry_id = entry1_id OR winner_entry_id = entry2_id),
  CHECK (status <> 'completed' OR (score_text IS NOT NULL AND winner_entry_id IS NOT NULL AND completed_by_user_id IS NOT NULL AND completed_at IS NOT NULL)),
  CHECK ((completed_by_user_id IS NULL AND completed_at IS NULL) OR (completed_by_user_id IS NOT NULL AND completed_at IS NOT NULL))
);
CREATE INDEX idx_tournament_matches_schedule
  ON tournament_matches(tournament_id, category_id, scheduled_start_at);
CREATE INDEX idx_tournament_matches_court_slot
  ON tournament_matches(scheduled_court_id, scheduled_start_at);
