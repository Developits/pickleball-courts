import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createSqliteDb } from "./helpers/sqliteDb.js";
import { MockD1Database } from "./helpers/mockDb.js";
import { resolveCampus } from "../functions/api/utils/campus.js";
import { getCurrentCourtSession } from "../functions/api/utils/courtSession.js";
import { onRequestGet as listCampuses } from "../functions/api/court/campuses.js";
import { createAuthenticatedRequest, TEST_JWT_SECRET } from "./helpers/auth.js";

const readProjectFile = (name) =>
  readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("fresh schema seeds both campuses and enforces per-campus sessions", () => {
  const db = createSqliteDb();
  const { sqlite } = db;

  assert.deepEqual(
    sqlite.prepare("SELECT name FROM campuses ORDER BY id").all().map((r) => r.name),
    ["Pukou Main Campus", "South Campus"],
  );
  assert.deepEqual(
    sqlite.prepare(`
      SELECT c.name, cp.name AS campus FROM courts c
      JOIN campuses cp ON cp.id = c.campus_id ORDER BY c.id
    `).all().map((r) => [r.name, r.campus]),
    [
      ["Court 1", "Pukou Main Campus"],
      ["Court 2", "Pukou Main Campus"],
      ["Court 3", "Pukou Main Campus"],
      ["South Court 1", "South Campus"],
      ["South Court 2", "South Campus"],
    ],
  );

  const pukouId = sqlite.prepare("SELECT id FROM campuses WHERE name = 'Pukou Main Campus'").get().id;
  const southId = sqlite.prepare("SELECT id FROM campuses WHERE name = 'South Campus'").get().id;
  sqlite.prepare("INSERT INTO court_sessions (date, campus_id, is_open) VALUES ('2026-12-24', ?, 1)").run(pukouId);
  // Same date at the other campus is allowed; same campus+date is not.
  sqlite.prepare("INSERT INTO court_sessions (date, campus_id, is_open) VALUES ('2026-12-24', ?, 1)").run(southId);
  assert.throws(
    () => sqlite.prepare("INSERT INTO court_sessions (date, campus_id, is_open) VALUES ('2026-12-24', ?, 0)").run(pukouId),
    /UNIQUE constraint failed/,
  );
  assert.throws(
    () => sqlite.prepare("INSERT INTO courts (name, campus_id) VALUES ('Court 1', ?)").run(pukouId),
    /UNIQUE constraint failed/,
  );
});

test("migrate_010 upgrades a populated database preserving courts, matches and sessions", () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  // Minimal pre-010 shapes for the tables migrate_010 touches.
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE courts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'available', reserved_for TEXT,
      current_match_id INTEGER
    );
    CREATE TABLE court_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL,
      is_open BOOLEAN NOT NULL DEFAULT FALSE, opened_by_supervisor_id INTEGER,
      opened_at DATETIME, closed_at DATETIME, closed_by_supervisor_id INTEGER
    );
    CREATE UNIQUE INDEX idx_court_sessions_date ON court_sessions(date);
    CREATE TABLE qr_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE NOT NULL,
      supervisor_id INTEGER NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NOT NULL
    );
    CREATE TABLE check_ins (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      checked_in_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      checked_out_at DATETIME, is_manual BOOLEAN NOT NULL DEFAULT FALSE,
      checked_in_by_supervisor_id INTEGER
    );
    CREATE TABLE matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      court_id INTEGER NOT NULL REFERENCES courts(id)
    );
    INSERT INTO users (id) VALUES (1);
    INSERT INTO courts (name, status, current_match_id) VALUES ('Court 1', 'occupied', 7), ('Court 2', 'available', NULL), ('Court 3', 'reserved', NULL);
    INSERT INTO court_sessions (date, is_open, opened_by_supervisor_id) VALUES ('2026-12-20', 1, 1);
    INSERT INTO matches (id, court_id) VALUES (7, 1);
    INSERT INTO check_ins (user_id, checked_in_at, checked_in_by_supervisor_id) VALUES (1, '2026-12-20 10:00:00', 1);
  `);

  sqlite.exec(readProjectFile("migrate_010_multi_campus.sql"));

  assert.deepEqual(
    sqlite.prepare("SELECT name FROM campuses ORDER BY id").all().map((r) => r.name),
    ["Pukou Main Campus", "South Campus"],
  );
  assert.deepEqual(
    sqlite.prepare(`
      SELECT c.id, c.name, c.campus_id, c.status, c.current_match_id
      FROM courts c ORDER BY c.id
    `).all().map((r) => [r.id, r.name, r.campus_id, r.status, r.current_match_id]),
    [
      [1, "Court 1", 1, "occupied", 7],
      [2, "Court 2", 1, "available", null],
      [3, "Court 3", 1, "reserved", null],
      [4, "South Court 1", 2, "available", null],
      [5, "South Court 2", 2, "available", null],
    ],
  );
  const session = sqlite.prepare("SELECT id, date, campus_id, is_open FROM court_sessions").get();
  assert.deepEqual([session.date, session.campus_id, session.is_open], ["2026-12-20", 1, 1]);
  assert.equal(sqlite.prepare("SELECT session_id FROM check_ins").get().session_id, session.id);
  assert.equal(sqlite.prepare("SELECT c.name FROM matches m JOIN courts c ON c.id = m.court_id").get().name, "Court 1");
  assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
  assert.throws(
    () => sqlite.prepare("INSERT INTO court_sessions (date, campus_id) VALUES ('2026-12-20', 1)").run(),
    /UNIQUE constraint failed/,
  );
});

test("resolveCampus defaults to Pukou Main Campus and honours an explicit id", async () => {
  const campuses = [
    { id: 1, name: "Pukou Main Campus" },
    { id: 2, name: "South Campus" },
  ];
  const env = {
    DB: new MockD1Database(({ sql, bindings }) => {
      if (sql.includes("WHERE name = ?")) return campuses.find((c) => c.name === bindings[0]) ?? null;
      if (sql.includes("WHERE id = ?")) return campuses.find((c) => c.id === bindings[0]) ?? null;
      return null;
    }),
  };
  assert.deepEqual(await resolveCampus(env), campuses[0]);
  assert.deepEqual(await resolveCampus(env, 2), campuses[1]);
  assert.equal(await resolveCampus(env, 999), null);
});

test("GET /api/court/campuses lists campuses for authenticated users", async () => {
  const env = {
    DB: new MockD1Database(({ sql }) => {
      if (sql.includes("rate_limits") && sql.startsWith("INSERT")) {
        return { request_count: 1, expires_at: Math.floor(Date.now() / 1000) + 60 };
      }
      if (sql.includes("FROM rate_limits")) return null;
      if (sql.includes("FROM campuses")) {
        return {
          results: [
            { id: 1, name: "Pukou Main Campus" },
            { id: 2, name: "South Campus" },
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }),
    JWT_SECRET: TEST_JWT_SECRET,
  };
  const request = await createAuthenticatedRequest("/api/court/campuses");
  const response = await listCampuses({ request, env });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.campuses.map((c) => c.name), ["Pukou Main Campus", "South Campus"]);
});

test("getCurrentCourtSession scopes by campus when campusId is given", async () => {
  let seenBindings = null;
  const env = {
    DB: new MockD1Database(({ sql, bindings }) => {
      seenBindings = bindings;
      assert.match(sql, /campus_id = \?/);
      return { id: 5, date: bindings[0], campus_id: bindings[1], is_open: 1 };
    }),
  };
  const result = await getCurrentCourtSession(env, new Date("2026-12-24T00:00:00Z"), 2);
  assert.equal(result.isOpen, true);
  assert.equal(result.session.campus_id, 2);
  assert.deepEqual(seenBindings, ["2026-12-24", 2]);
});
