-- migrate_010: multi-campus (BR-16, DATABASE.md §7.1)
-- Adds campuses, assigns existing courts/sessions to Pukou Main Campus,
-- seeds South Campus with two courts, and links QR tokens/check-ins to
-- the court session (and therefore campus) they belong to.
-- Existing IDs, matches and statistics are preserved.

PRAGMA foreign_keys = OFF;

-- Campuses ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS campuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL CHECK (length(trim(name)) > 0),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO campuses (name)
SELECT 'Pukou Main Campus' WHERE NOT EXISTS (
  SELECT 1 FROM campuses WHERE name = 'Pukou Main Campus'
);
INSERT INTO campuses (name)
SELECT 'South Campus' WHERE NOT EXISTS (
  SELECT 1 FROM campuses WHERE name = 'South Campus'
);

-- Courts: rebuild with campus_id NOT NULL FK ------------------------------
CREATE TABLE courts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  campus_id INTEGER NOT NULL REFERENCES campuses(id),
  status TEXT NOT NULL DEFAULT 'available',
  reserved_for TEXT,
  current_match_id INTEGER,
  UNIQUE (campus_id, name)
);

INSERT INTO courts_new (id, name, campus_id, status, reserved_for, current_match_id)
SELECT
  id,
  name,
  (SELECT id FROM campuses WHERE name = 'Pukou Main Campus'),
  status,
  reserved_for,
  current_match_id
FROM courts;

DROP TABLE courts;
ALTER TABLE courts_new RENAME TO courts;

INSERT INTO courts (name, campus_id, status)
SELECT 'South Court 1', id, 'available' FROM campuses
WHERE name = 'South Campus'
  AND NOT EXISTS (SELECT 1 FROM courts WHERE name = 'South Court 1');
INSERT INTO courts (name, campus_id, status)
SELECT 'South Court 2', id, 'available' FROM campuses
WHERE name = 'South Campus'
  AND NOT EXISTS (SELECT 1 FROM courts WHERE name = 'South Court 2');

CREATE INDEX idx_courts_status ON courts(status);
CREATE INDEX idx_courts_campus_status ON courts(campus_id, status);

-- Court sessions: rebuild with campus_id, unique per (campus, date) -------
CREATE TABLE court_sessions_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  campus_id INTEGER NOT NULL REFERENCES campuses(id),
  is_open BOOLEAN NOT NULL DEFAULT FALSE,
  opened_by_supervisor_id INTEGER,
  opened_at DATETIME,
  closed_at DATETIME,
  closed_by_supervisor_id INTEGER,
  FOREIGN KEY (opened_by_supervisor_id) REFERENCES users(id),
  FOREIGN KEY (closed_by_supervisor_id) REFERENCES users(id)
);

INSERT INTO court_sessions_new (
  id, date, campus_id, is_open, opened_by_supervisor_id,
  opened_at, closed_at, closed_by_supervisor_id
)
SELECT
  id,
  date,
  (SELECT id FROM campuses WHERE name = 'Pukou Main Campus'),
  is_open,
  opened_by_supervisor_id,
  opened_at,
  closed_at,
  closed_by_supervisor_id
FROM court_sessions;

DROP TABLE court_sessions;
ALTER TABLE court_sessions_new RENAME TO court_sessions;

CREATE UNIQUE INDEX idx_court_sessions_campus_date
  ON court_sessions(campus_id, date);
CREATE INDEX idx_court_sessions_is_open ON court_sessions(is_open);
CREATE INDEX idx_court_sessions_campus_is_open
  ON court_sessions(campus_id, is_open);

-- QR tokens and check-ins: session link -----------------------------------
ALTER TABLE qr_tokens ADD COLUMN session_id INTEGER REFERENCES court_sessions(id);
CREATE INDEX idx_qr_tokens_session_id ON qr_tokens(session_id);

ALTER TABLE check_ins ADD COLUMN session_id INTEGER REFERENCES court_sessions(id);
CREATE INDEX idx_checkins_session_checked_out
  ON check_ins(session_id, checked_out_at);

-- Backfill historical check-ins to the Pukou session of the same date.
UPDATE check_ins
SET session_id = (
  SELECT cs.id FROM court_sessions cs
  WHERE cs.date = date(check_ins.checked_in_at)
    AND cs.campus_id = (SELECT id FROM campuses WHERE name = 'Pukou Main Campus')
)
WHERE session_id IS NULL
  AND EXISTS (
    SELECT 1 FROM court_sessions cs
    WHERE cs.date = date(check_ins.checked_in_at)
      AND cs.campus_id = (SELECT id FROM campuses WHERE name = 'Pukou Main Campus')
  );

PRAGMA foreign_keys = ON;
PRAGMA foreign_key_check;
