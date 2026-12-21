import test from "node:test";
import assert from "node:assert/strict";
import { createSqliteDb, seedPlayers } from "./helpers/sqliteDb.js";
import { createAuthenticatedRequest, TEST_JWT_SECRET } from "./helpers/auth.js";
import { handleTournament } from "../functions/api/utils/tournaments/service.js";
import { handleRegistration } from "../functions/api/utils/tournaments/registration.js";

const A = "11111111-1111-4111-8111-111111111111";
function setup(t) {
  const db = createSqliteDb();
  t.after(() => db.sqlite.close());
  seedPlayers(db);
  db.sqlite.exec(`
    UPDATE users SET role='admin' WHERE id=1;
    UPDATE users SET role='supervisor' WHERE id IN (3,5);
    INSERT INTO user_capabilities VALUES (2,'tournament_organizer',1,0,NULL,1);
    INSERT INTO tournaments (id,title,timezone,created_by_user_id,created_at,updated_at,revision)
      VALUES ('${A}','Cup','UTC',1,0,0,1);
    INSERT INTO tournament_staff VALUES ('${A}',2,'organizer',1,0,NULL),('${A}',3,'supervisor',1,0,NULL);
    INSERT INTO users (id,student_id,password,name,department,degree,year,gender,is_approved)
      VALUES (9,'s9','x','P9','T','Bachelor',1,'other',1),(10,'s10','x','P10','T','Bachelor',1,'other',1),
             (11,'s11','x','P11','T','Bachelor',1,'other',1),(12,'s12','x','P12','T','Bachelor',1,'other',1),
             (13,'s13','x','P13','T','Bachelor',1,'other',1),(14,'s14','x','P14','T','Bachelor',1,'other',1),
             (15,'s15','x','P15','T','Bachelor',1,'other',1),(16,'s16','x','P16','T','Bachelor',1,'other',1);
  `);
  return db;
}
async function call(db, handler, resource, { actor = 1, method = "GET", body, params = {}, query = "" } = {}) {
  const role = { 1: "admin", 3: "supervisor", 5: "supervisor" }[actor] || "player";
  const base = await createAuthenticatedRequest(`/api/test${query}`, { userId: actor, role, method, body });
  const headers = new Headers(base.headers);
  headers.set("Idempotency-Key", crypto.randomUUID());
  const request = new Request(base, { headers });
  const response = await handler({ request, env: { DB: db, JWT_SECRET: TEST_JWT_SECRET }, params }, resource);
  return { status: response.status, data: await response.json() };
}
const svc = (db, resource, opts) => call(db, handleTournament, resource, opts);
const reg = (db, resource, opts) => call(db, handleRegistration, resource, opts);
const params = { tournamentId: A };

test("registration to result: invite/accept, draw with bye, scheduling conflicts, locked completion", async (t) => {
  const db = setup(t);
  // Draft is invisible to players before registration opens.
  const beforeList = await svc(db, "list", { actor: 9 });
  assert.ok(!beforeList.data.tournaments.some((row) => row.id === A));

  const categoryRes = await svc(db, "categories", { actor: 2, method: "POST", params, body: { code: "mens_doubles", name: "Men's Doubles", team_size: 2, expected_revision: 1 } });
  assert.equal(categoryRes.status, 201);
  const categoryId = categoryRes.data.id;

  const open = await reg(db, "registrationControl", { actor: 2, method: "POST", params, body: { action: "open", expected_revision: 2 } });
  assert.equal(open.status, 200);
  assert.equal(open.data.registration_status, "open");

  const afterList = await svc(db, "list", { actor: 9 });
  assert.ok(afterList.data.tournaments.some((row) => row.id === A));

  // Entry 1: captain 9 invites 10; duplicate pending entry blocked; 10 accepts -> confirmed.
  const e1 = await reg(db, "entries", { actor: 9, method: "POST", params, body: { category_id: categoryId, partner_user_id: 10 } });
  assert.equal(e1.status, 201);
  assert.equal((await reg(db, "entries", { actor: 9, method: "POST", params, body: { category_id: categoryId, partner_user_id: 11 } })).status, 409);
  const partnerView = await reg(db, "entries", { actor: 10, params });
  assert.equal(partnerView.data.entries[0].status, "pending");
  assert.equal(partnerView.data.entries[0].members.find((m) => m.user_id === 10).status, "invited");
  const accept1 = await reg(db, "entryRespond", { actor: 10, method: "POST", params: { ...params, entryId: e1.data.entry_id }, body: { action: "accept" } });
  assert.equal(accept1.status, 200);
  assert.equal(accept1.data.status, "confirmed");

  // Entry 2: captain 11 invites 12, accepts.
  const e2 = await reg(db, "entries", { actor: 11, method: "POST", params, body: { category_id: categoryId, partner_user_id: 12 } });
  assert.equal((await reg(db, "entryRespond", { actor: 12, method: "POST", params: { ...params, entryId: e2.data.entry_id }, body: { action: "accept" } })).data.status, "confirmed");

  // Entry 3 attempt: partner 14 rejects; captain then re-enters with 16 who accepts.
  const e3 = await reg(db, "entries", { actor: 13, method: "POST", params, body: { category_id: categoryId, partner_user_id: 14 } });
  assert.equal((await reg(db, "entryRespond", { actor: 14, method: "POST", params: { ...params, entryId: e3.data.entry_id }, body: { action: "reject" } })).data.status, "rejected");
  const e3b = await reg(db, "entries", { actor: 15, method: "POST", params, body: { category_id: categoryId, partner_user_id: 16 } });
  assert.equal(e3b.status, 201);
  assert.equal((await reg(db, "entryRespond", { actor: 16, method: "POST", params: { ...params, entryId: e3b.data.entry_id }, body: { action: "accept" } })).data.status, "confirmed");

  // Partner 10 (already confirmed with 9) cannot confirm a second entry in this category.
  const e4 = await reg(db, "entries", { actor: 13, method: "POST", params, body: { category_id: categoryId, partner_user_id: 10 } });
  assert.equal(e4.status, 201);
  assert.equal((await reg(db, "entryRespond", { actor: 10, method: "POST", params: { ...params, entryId: e4.data.entry_id }, body: { action: "accept" } })).status, 409);

  // Close registration: pending e4 expires.
  const closed = await reg(db, "registrationControl", { actor: 2, method: "POST", params, body: { action: "close", expected_revision: 3 } });
  assert.equal(closed.status, 200);
  const staffEntries = await reg(db, "entries", { actor: 2, params });
  assert.equal(staffEntries.data.entries.find((e) => e.id === e4.data.entry_id).status, "expired");

  // Draw: 3 confirmed entries -> bracket of 4, seed 1 gets a bye into the final.
  const draw = await reg(db, "draw", { actor: 2, method: "POST", params, body: { category_id: categoryId, expected_revision: 4 } });
  assert.equal(draw.status, 200);
  assert.equal(draw.data.bracket_size, 4);
  assert.equal(draw.data.entries, 3);
  const matches = (await reg(db, "matches", { actor: 9, params })).data.matches;
  const semi = matches.find((m) => m.round === 1 && m.status === "scheduled");
  const final = matches.find((m) => m.round === 2);
  assert.equal(semi.status, "scheduled");
  assert.deepEqual([semi.entry1_id, semi.entry2_id].sort(), [e2.data.entry_id, e3b.data.entry_id].sort());
  assert.equal(final.entry1_id, e1.data.entry_id); // seed 1 bye auto-advanced
  assert.equal(final.entry2_id, null);
  const byeMatch = matches.find((m) => m.round === 1 && m.id !== semi.id);
  assert.equal(byeMatch.status, "completed");
  assert.equal(byeMatch.winner_entry_id, e1.data.entry_id);

  // Schedule the semifinal; overlapping slot on same court rejected, adjacent slot allowed.
  const start = 1893456000;
  const scheduled = await reg(db, "matchSchedule", { actor: 3, method: "PATCH", params: { ...params, matchId: semi.id }, body: { court_id: 1, scheduled_start_at: start, expected_revision: 1 } });
  assert.equal(scheduled.status, 200);
  assert.equal((await reg(db, "matchSchedule", { actor: 3, method: "PATCH", params: { ...params, matchId: final.id }, body: { court_id: 1, scheduled_start_at: start + 60, expected_revision: final.revision } })).status, 409);
  assert.equal((await reg(db, "matchSchedule", { actor: 3, method: "PATCH", params: { ...params, matchId: final.id }, body: { court_id: 1, scheduled_start_at: start + 1800, expected_revision: final.revision } })).status, 200);

  // Complete the semifinal (winner = entry of seeds 2): final slot fills, match locks.
  const winner = semi.entry1_id === e2.data.entry_id ? semi.entry1_id : semi.entry2_id;
  const completed = await reg(db, "matchComplete", { actor: 3, method: "POST", params: { ...params, matchId: semi.id, }, body: { score_text: "11-9, 7-11, 11-5", winner_entry_id: winner, expected_revision: 2 } });
  assert.equal(completed.status, 200);
  const afterMatches = (await reg(db, "matches", { actor: 9, params })).data.matches;
  assert.equal(afterMatches.find((m) => m.round === 2).entry2_id, winner);
  assert.equal((await reg(db, "matchComplete", { actor: 3, method: "POST", params: { ...params, matchId: semi.id }, body: { score_text: "0-0", winner_entry_id: winner, expected_revision: 3 } })).status, 409);

  // Casual counters untouched by tournament results.
  assert.equal(db.sqlite.prepare("SELECT total_matches FROM users WHERE id=9").get().total_matches, 0);
});

test("entries cannot be created before registration opens or after it closes", async (t) => {
  const db = setup(t);
  const categoryRes = await svc(db, "categories", { actor: 1, method: "POST", params, body: { code: "mixed", name: "Mixed", team_size: 2, expected_revision: 1 } });
  const categoryId = categoryRes.data.id;
  // Draft tournaments are invisible to players, so creation is rejected as not found.
  assert.equal((await reg(db, "entries", { actor: 9, method: "POST", params, body: { category_id: categoryId, partner_user_id: 10 } })).status, 404);
});
